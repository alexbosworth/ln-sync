const EventEmitter = require('events');

const asyncMap = require('async/map');
const {decodeChanId} = require('bolt07');
const {getChannel} = require('ln-service');
const {getChannels} = require('ln-service');
const {getWalletInfo} = require('ln-service');
const {subscribeToBlocks} = require('ln-service');
const {subscribeToForwardRequests} = require('ln-service');
const {subscribeToForwards} = require('ln-service');

const channelsRefreshMs = 1000 * 10;
const earliest = (a, b) => a < b ? a : b;
const htlcId = n => [n.in_channel, n.in_payment].join();
const {isArray} = Array;
const isChannel = n => typeof n === 'string' && /^\d+x\d+x\d+$/.test(n);
const {isFinite} = Number;
const isKey = n => typeof n === 'string' && /^[0-9A-F]{66}$/i.test(n);
const isLimit = n => isUnset(n) || (isFinite(n) && n >= 0);
const isPair = n => !!n && isKey(n.inbound_peer) && isKey(n.outbound_peer);
const isUnset = n => n === undefined || n === null;
const {keys} = Object;
const max = arr => Math.max(...arr);
const min = arr => Math.min(...arr);
const now = () => new Date().toISOString();
const noHtlcsAllowed = 0;
const secondsAgoDate = n => new Date(Date.now() - (1000 * n)).toISOString();
const secondsPerHour = 60 * 60;

/** Enforce forward request rules

  Defining `only_allow` will setup an exclusive allowed list of peers or pairs
  Defining `only_disallow` will setup a ban list of peers or pairs

  When an 'error' is emitted the rules stop being enforced, and LND will go
  back to forwarding without restrictions unless it runs `requireinterceptor`

  {
    lnd: <Authenticated LND API Object>
    [max_new_pending_per_hour]: <Max Per Hour New Pending Forwards Number>
    [max_seconds_since_last_block]: <Max Seconds Since Last New Block Number>
    [min_activation_age]: <Minimum Confirmed Blocks For Routing Channel Number>
    [only_allow]: [{
      inbound_peer: <Only Allow Inbound Peer Public Key Hex String>
      outbound_peer: <Only Allow Outbound Peer Public Key Hex String>
    }]
    [only_disallow]: [{
      inbound_peer: <Only Disallow Inbound Peer Public Key Hex String>
      outbound_peer: <Only Disallow Outbound Peer Public Key Hex String>
    }]
    [stop_channels]: [<Channel Id to Stop Traffic On String>]
  }

  A forward can ask for the next peer instead of an outbound channel: it has
  an `out_public_key` and no `out_channel`. `min_activation_age` applies to
  the oldest active channel with that peer.

  @event 'rejected'
  {
    in_channel: <Inbound Standard Format Channel Id String>
    [out_channel]: <Requested Outbound Channel Standard Format Id String>
    [out_public_key]: <Requested Outbound Peer Public Key Hex String>
    reject_reason: <Rejection Reason String>
  }

  @returns
  <Forward Request Enforcement EventEmitter Object>
*/
module.exports = args => {
  if (!!args.only_allow && !!args.only_disallow) {
    throw new Error('ExpectedEitherAllowOrDisallowPairsToEnforceForwardRules');
  }

  if (!!args.only_allow && !isArray(args.only_allow)) {
    throw new Error('ExpectedArrayOfOnlyAllowPairs');
  }

  if (!!args.only_disallow && !isArray(args.only_disallow)) {
    throw new Error('ExpectedArrayOfOnlyDisallowPairs');
  }

  if (!!args.only_allow && !args.only_allow.length) {
    throw new Error('ExpectedOnlyAllowPairsToEnforceForwardRequestRules');
  }

  if (!!args.only_disallow && !args.only_disallow.length) {
    throw new Error('ExpectedOnlyDisallowPairsToEnforceForwardRequestRules');
  }

  if (!args.lnd) {
    throw new Error('ExpectedLndToEnforceForwardRequestRules');
  }

  // A pair that is missing a peer key would never match a forward
  if (!(args.only_allow || args.only_disallow || []).every(isPair)) {
    throw new Error('ExpectedPeerPublicKeysInForwardRequestRulePairs');
  }

  if (!!args.stop_channels && !isArray(args.stop_channels)) {
    throw new Error('ExpectedArrayOfStopChannelsToEnforceForwardRules');
  }

  if (!(args.stop_channels || []).every(isChannel)) {
    throw new Error('ExpectedStandardFormatChannelIdsInStopChannels');
  }

  // A limit that is not a number would turn its rule off without notice
  if (!isLimit(args.max_new_pending_per_hour)) {
    throw new Error('ExpectedMaxNewPendingPerHourNumberToEnforceRules');
  }

  if (!isLimit(args.max_seconds_since_last_block)) {
    throw new Error('ExpectedMaxSecondsSinceLastBlockNumberToEnforceRules');
  }

  if (!isLimit(args.min_activation_age)) {
    throw new Error('ExpectedMinActivationAgeNumberToEnforceForwardRules');
  }

  const chain = {};
  const channelIds = {};
  const channelKeys = {};
  const emitter = new EventEmitter();
  const htlcs = {};
  const isChain = args.max_seconds_since_last_block || args.min_activation_age;
  const node = {};
  const status = {};
  const stopChannels = args.stop_channels || [];
  const subs = [];

  // Get the ids of the local channels, which have aliases and other ids
  const refreshChannelIds = async () => {
    // Forwards that need the ids at the same time share a single listing
    const listing = status.listing || getChannels({lnd: args.lnd});

    status.listing = listing;

    try {
      const {channels} = await listing;

      channels.map(n => [n.id].concat(n.other_ids)).forEach(ids => {
        return ids.forEach(id => channelIds[id] = ids);
      });

      return;
    } finally {
      // The next forward that needs the ids starts a new listing
      if (status.listing === listing) {
        delete status.listing;
      }
    }
  };

  // Make sure that the ids of the channels of a forward are known
  const loadChannelIds = async request => {
    const out = request.out_channel;

    // Local channels can be referenced by an alias or other id
    if (!channelIds[request.in_channel]) {
      await refreshChannelIds();
    }

    // An inbound channel that has no other ids is only known by its id
    const inIds = channelIds[request.in_channel] || [request.in_channel];

    // Cache the ids so that channels are only looked up for new channels
    channelIds[request.in_channel] = inIds;

    const isListing = !!status.listing;
    const isOutChannelKnown = !!channelIds[out] || !!channelKeys[out];

    // A forward to a peer has no outbound channel id to look up
    const isOutKnown = isOutChannelKnown || !!request.out_public_key;
    const sinceRefresh = Date.now() - (status.out_refreshed_at || 0);

    // An unfamiliar outbound channel can be the alias of a new channel.
    // Senders pick the outbound id, so limit how often channels are listed
    if (!isOutKnown && !isListing && sinceRefresh > channelsRefreshMs) {
      status.out_refreshed_at = Date.now();

      await refreshChannelIds();
    }

    // Wait for a listing in progress so the same forwards resolve alike
    if (!isOutKnown && isListing) {
      await refreshChannelIds();
    }

    return;
  };

  // Get the public keys of the nodes of a channel
  const getKeys = async id => {
    // Exit early when the channel keys are cached
    if (!!channelKeys[id]) {
      return channelKeys[id];
    }

    // A local channel can be in the graph under another one of its ids
    const found = await asyncMap(channelIds[id] || [id], async id => {
      try {
        const {policies} = await getChannel({id, lnd: args.lnd});

        return policies.map(n => n.public_key);
      } catch (err) {
        // Ignore errors, the channel may be found under another id
        return;
      }
    });

    const [keys] = found.filter(n => !!n);

    if (!keys) {
      throw [404, 'FailedToFindChannelKeys'];
    }

    // Cache the associated keys with this channel id
    channelKeys[id] = keys;

    return keys;
  };

  // LND returns public keys in lower case, so match the pairs in lower case
  const pairs = (args.only_allow || args.only_disallow || []).map(pair => ({
    inbound_peer: pair.inbound_peer.toLowerCase(),
    outbound_peer: pair.outbound_peer.toLowerCase(),
  }));

  // When nothing is listening to the events, stop listening to forward reqs
  emitter.on('removeListener', () => {
    // Exit early when there are still listeners
    if (emitter.listenerCount('rejected')) {
      return;
    }

    // Remove all attached subscriptions
    return subs.forEach(n => n.removeAllListeners());
  });

  // Stop everything if there is an error
  const emitError = err => {
    // Exit early when an earlier error already stopped the enforcement
    if (!!status.is_stopped) {
      return;
    }

    status.is_stopped = true;

    // Remove all attached subscriptions
    subs.forEach(n => n.removeAllListeners());

    return emitter.emit('error', err);
  };

  // Keep track of blocks when there is a blockchain constraint
  if (!!isChain) {
    const subBlocks = subscribeToBlocks({lnd: args.lnd});

    // Update the latest block time every block
    subBlocks.on('block', async ({height, id}) => {
      const isKnownChain = !!chain.current_block_id;

      // LND sends the current tip on subscribing, which is not a new block
      if (id === chain.current_block_id) {
        return;
      }

      chain.current_block_height = height;
      chain.current_block_id = id;

      // Exit early when this block replaces the known tip, at any height
      if (!!isKnownChain) {
        return chain.latest_block_at = now();
      }

      try {
        const wallet = await getWalletInfo({lnd: args.lnd});

        // A new block could have arrived while getting the wallet info
        if (!!chain.latest_block_at) {
          return;
        }

        // A block header can have a time that is ahead of the clock
        chain.latest_block_at = earliest(wallet.latest_block_at, now());

        return;
      } catch (err) {
        return emitError(err);
      }
    });

    subBlocks.on('error', err => {
      return emitError([503, 'UnexpectedErrorInBlocksSubscription', {err}]);
    });

    subs.push(subBlocks);
  }

  // Keep track of HTLCs when there is an HTLC rate constraint
  if (!!args.max_new_pending_per_hour) {
    const subForwards = subscribeToForwards({lnd: args.lnd});

    subForwards.on('error', err => emitError(err));

    subForwards.on('forward', htlc => {
      // Pending HTLCs are identified by their inbound channel and HTLC index
      const id = htlcId(htlc);

      // Exit early and remove the pending HTLC when resolved
      if (htlc.is_confirmed || htlc.is_failed) {
        return delete htlcs[id];
      }

      // Ignore HTLCs that don't have an inbound channel
      if (!htlc.in_channel || !htlc.in_payment) {
        return;
      }

      // Ignore HTLCs that don't have an outbound channel
      if (!htlc.out_channel || !htlc.out_payment) {
        return;
      }

      // Record the time of this HTLC
      return htlcs[id] = htlc.at;
    });

    subs.push(subForwards);
  }

  const subForwardRequests = subscribeToForwardRequests({lnd: args.lnd});

  subs.push(subForwardRequests);

  subForwardRequests.on('error', err => {
    return emitError([503, 'UnexpectedErrorInForwardInterceptor', {err}]);
  });

  subForwardRequests.on('forward_request', async request => {
    const reject = async reason => {
      // Fail the HTLC before telling listeners, a listener could throw
      try {
        await request.reject();
      } catch (err) {
        // The forward is still held on the stream, so close the stream
        subForwardRequests.cancel();

        return emitError([503, 'FailedToRejectForwardRequest', {err}]);
      }

      return emitter.emit('rejected', {
        in_channel: request.in_channel,
        out_channel: request.out_channel,
        out_public_key: request.out_public_key,
        reject_reason: reason,
      });
    };

    // When enforcing chain based rules make sure chain info is present
    if (!!isChain && !chain.latest_block_at) {
      try {
        const walletInfo = await getWalletInfo({lnd: args.lnd});

        // A newer block could have arrived while getting the wallet info
        if (!chain.latest_block_at) {
          const headerAt = walletInfo.latest_block_at;

          chain.current_block_height = walletInfo.current_block_height;
          chain.current_block_id = walletInfo.current_block_hash;

          // A block header can have a time that is ahead of the clock
          chain.latest_block_at = earliest(headerAt, now());
        }
      } catch (err) {
        // Make sure to resolve the HTLC before quitting
        await reject('FailedToGetWalletInfoForChainConstraints');

        return emitError([503, 'FailedToGetWalletInfoForChainConstraints']);
      }
    }

    // Make sure no stop channel list violations
    if (!!stopChannels.length) {
      // Exit early when the inbound channel is on the stop channels list
      if (stopChannels.includes(request.in_channel)) {
        return reject('InboundChannelDeniedDueToStopList');
      }

      try {
        // Local channels can be referenced by an alias or other id
        await loadChannelIds(request);

        const inIds = channelIds[request.in_channel];

        if (inIds.some(id => stopChannels.includes(id))) {
          return reject('InboundChannelDeniedDueToStopList');
        }

        const outPeer = request.out_public_key;

        // Make sure that the outbound channel is a known identity key pair
        const outKeys = !outPeer ? await getKeys(request.out_channel) : [];

        // Map channels to stop into public key id pairs
        const stopPairs = await asyncMap(stopChannels, getKeys);

        const stopOut = outKeys.join();

        // A forward to a peer can go out on a stopped channel with the peer
        if (stopPairs.some(n => n.includes(outPeer))) {
          return reject('OutboundChannelDeniedDueToStopList');
        }

        // Since outbound is non-strict, reject any identical outbound key pair
        if (stopPairs.map(n => n.join()).includes(stopOut)) {
          return reject('OutboundChannelDeniedDueToStopList');
        }
      } catch (err) {
        return reject('FailedToFindChannelDetailsForReferencedStopChannel');
      }
    }

    // Make sure that only explicitly specified edges allow routing
    if (!!isArray(args.only_allow) || !!isArray(args.only_disallow)) {
      const edges = [request.in_channel, request.out_channel];
      const hasAllowList = !!args.only_allow;
      const hasDenyList = !!args.only_disallow;

      try {
        // The local key is needed to tell which channel key is the peer
        if (!node.public_key) {
          const walletInfo = await getWalletInfo({lnd: args.lnd});

          node.public_key = walletInfo.public_key;
        }

        // Channels can be referenced by an alias that is not in the graph
        await loadChannelIds(request);

        const isPeer = n => n !== node.public_key;

        // A forward to a peer has no outbound channel to get the keys of
        const channels = edges.filter(n => !!n);

        const [inKeys, outKeys] = await asyncMap(channels, getKeys);

        // The peer is the key that is not the local key, in can equal out
        const inKey = inKeys.find(isPeer);
        const outKey = request.out_public_key || outKeys.find(isPeer);

        // Look for this pairing in the allow/disallow list
        const isListed = !!pairs.find(rule => {
          return rule.inbound_peer === inKey && rule.outbound_peer === outKey;
        });

        // Allow list means the pair must be listed, deny means must not be
        const isAllowed = hasAllowList && isListed || hasDenyList && !isListed;

        // Block the forward when not explicitly allowed
        if (hasAllowList && !isAllowed) {
          return reject('RoutingPairNotDeclaredInOnlyAllowList');
        }

        if (hasDenyList && !isAllowed) {
          return reject('RoutingPairSpecifiedInDenyForwardsList');
        }
      } catch (err) {
        return reject('FailedToFindChannelDetailsForReferencedChannel');
      }
    }

    const outHeights = [];

    // The ids of the channels are needed to tell when they confirmed
    if (!!args.min_activation_age) {
      try {
        await loadChannelIds(request);

        // A forward to a peer can go out on the oldest channel with the peer
        if (!!request.out_public_key) {
          // Channels are not cached, a channel that closed cannot be used
          const {channels} = await getChannels({
            is_active: true,
            lnd: args.lnd,
            partner_public_key: request.out_public_key,
          });

          // A peer that has no channel has no activated channel
          outHeights.push(min(channels.map(({id}) => {
            return decodeChanId({channel: id}).block_height;
          })));
        }
      } catch (err) {
        return reject('FailedToFindChannelDetailsForActivationAge');
      }
    }

    // The rules below are checked without waiting on anything, so that a
    // forward is counted as pending before the next forward is checked and
    // the block time is not out of date when the forward is accepted

    // Enforce a rule that we must have a recent block
    if (!!args.max_seconds_since_last_block) {
      const oldest = secondsAgoDate(args.max_seconds_since_last_block);

      if (chain.latest_block_at < oldest) {
        return reject('LastBlockReceivedTooLongAgo');
      }
    }

    // Block all HTLCs when no pending forwards allowed
    if (args.max_new_pending_per_hour === noHtlcsAllowed) {
      return reject('NoNewHtlcsAccepted');
    }

    // Enforce maximum new pending forwards per hour rule
    if (!!args.max_new_pending_per_hour) {
      const after = secondsAgoDate(secondsPerHour);

      // Forget about HTLCs that were last updated before the time frame
      keys(htlcs).filter(n => htlcs[n] <= after).forEach(n => delete htlcs[n]);

      if (keys(htlcs).length >= args.max_new_pending_per_hour) {
        return reject('TooManyNewPendingHtlcsInThePastHour');
      }
    }

    // Enforce minimum activation blocks constraint
    if (!!args.min_activation_age) {
      // Forwards must be confirmed before at least this block to be accepted
      const maxHeight = chain.current_block_height - args.min_activation_age;

      const edges = [request.in_channel, request.out_channel];

      // Convert the channel ids into funding outpoint confirmation heights
      const channelHeights = edges.filter(n => !!n).map(id => {
        // An alias does not have the confirm height, the channel id has it
        const [channel] = channelIds[id] || [id];

        return decodeChanId({channel}).block_height;
      });

      const heights = channelHeights.concat(outHeights);

      // Reject HTLCs when a channel involved is too new
      if (max(heights) > maxHeight) {
        return reject('WaitingForChannelConfirmationActivation');
      }
    }

    // Count the HTLC as pending now, LND reports the forward only later
    if (!!args.max_new_pending_per_hour) {
      htlcs[htlcId(request)] = now();
    }

    // No rules have been violated, the stream can end before the accept
    try {
      return await request.accept();
    } catch (err) {
      // The forward is still held on the stream, so close the stream
      subForwardRequests.cancel();

      return emitError([503, 'FailedToAcceptForwardRequest', {err}]);
    }
  });

  return emitter;
};
