const EventEmitter = require('node:events');
const {deepEqual} = require('node:assert').strict;
const {setTimeout: delay} = require('node:timers/promises');
const {encodeChanId} = require('bolt07');
const test = require('node:test');
const {throws} = require('node:assert').strict;

const {chanInfoResponse} = require('./../fixtures');
const enforceRules = require('./../../monitor/enforce_forward_request_rules');
const {getInfoResponse} = require('./../fixtures');
const {listChannelsResponse} = require('./../fixtures');

// A forward asks for an outbound channel, or for the key of the next peer
const isKey = n => typeof n === 'string';
const keyBuffer = n => isKey(n) ? Buffer.from(n, 'hex') : undefined;

// Block hashes repeat one byte, so they read the same when reversed
const makeHash = n => Buffer.alloc(32, n);
const makeKey = n => Buffer.alloc(33, n).toString('hex');
const makeChannel = height => encodeChanId({
  block_height: height,
  block_index: 1,
  output_index: 0,
});
const nowNs = () => (BigInt(Date.now()) * BigInt(1e6)).toString();

const alice = makeKey(3);
const bob = makeKey(4);
const carol = makeKey(0xc5);
const me = makeKey(2);

// Inbound channels with Alice
const in1 = makeChannel(100);
const in2 = makeChannel(101);

// Outbound channels with Bob and Carol
const out1 = makeChannel(102);
const out2 = makeChannel(103);
const out3 = makeChannel(104);
const out4 = makeChannel(105);

// Channels that cannot be found in the graph
const unknown = makeChannel(106);
const other = makeChannel(107);

// An alias id does not have the height that its channel confirmed at
const alias = makeChannel(16000000);

// A second forward that is sent 40 milliseconds after the first forward
const spaced = [[in1, out1]].concat(Array(7).fill(undefined), [[in1, out1]]);

// The node keys of each channel, in the order they appear in the graph
const channelKeys = {
  [in1.number]: [alice, me],
  [in2.number]: [me, alice],
  [out1.number]: [me, bob],
  [out2.number]: [bob, me],
  [out3.number]: [me, bob],
  [out4.number]: [me, carol],
};

const makeForwardRequest = ([inbound, outbound]) => ({
  custom_records: {},
  incoming_amount_msat: '2000',
  incoming_circuit_key: {chan_id: inbound.number, htlc_id: '0'},
  incoming_expiry: 200,
  outgoing_amount_msat: '1000',
  outgoing_expiry: 100,
  outgoing_requested_chan_id: outbound.number || '0',
  outgoing_requested_node_id: keyBuffer(outbound),
  payment_hash: Buffer.alloc(32),
});

const makeHtlcEvent = ({id, ns, out, type}) => ({
  event_type: type === 'settle' ? 'FORWARD' : type,
  forward_event: type === 'settle' ? undefined : {
    info: {
      incoming_amt_msat: '2000',
      incoming_timelock: 200,
      outgoing_amt_msat: '1000',
      outgoing_timelock: 100,
    },
  },
  incoming_channel_id: in1.number,
  incoming_htlc_id: id,
  outgoing_channel_id: out1.number,
  outgoing_htlc_id: out || id,
  settle_event: type === 'settle' ? {preimage: Buffer.alloc(32)} : undefined,
  timestamp_ns: ns || nowNs(),
});

const makeSubscription = ({delay, emit, err}) => {
  const state = {};
  const sub = new EventEmitter();

  sub.cancel = () => state.is_canceled = true;

  // LND calls back when a message is written to the stream, or fails to be
  sub.write = ({}, cbk = () => {}) => {
    state.is_write_failed = !!err;

    return cbk(err);
  };

  emit.forEach((data, i) => {
    return setTimeout(() => {
      // Exit early when canceled, LND sends nothing on a canceled stream
      if (!!state.is_canceled) {
        return;
      }

      // A stream that failed a write is expected to be canceled
      if (!!state.is_write_failed) {
        throw new Error('ExpectedCancelOfStreamAfterFailedWrite');
      }

      // Exit early when the subscription should emit an error
      if (data === 'error') {
        return sub.emit('error', 'err');
      }

      // Exit early when there is nothing to send at this time
      if (!data) {
        return;
      }

      return sub.emit('data', data);
    },
    delay + i * 5);
  });

  return sub;
};

const makeLnd = overrides => {
  const listed = [];

  return {
    chain: {
      registerBlockEpochNtfn: ({}) => makeSubscription({
        delay: overrides.blocks_delay || 1,
        emit: (overrides.blocks || []).map(block => {
          // Exit early when the subscription should emit an error
          if (block === 'error') {
            return block;
          }

          // A block is a height, or a height and an alternative block hash
          const [height, fill] = [].concat(block);

          return {height, hash: makeHash(fill || height)};
        }),
      }),
    },
    default: {
      listChannels: ({peer}, cbk) => {
        // Exit early when getting the channels should fail
        if (!!overrides.is_channels_failing) {
          return cbk('err');
        }

        // Exit early when getting the channels with a peer should fail
        if (!!peer && !!overrides.is_peer_channels_failing) {
          return cbk('err');
        }

        listed.push({});

        // The channels that are listed can be different on every request
        const lists = overrides.channel_lists || [];

        const list = lists[listed.length - 1] || overrides.channels || [];

        const [{remote_pubkey}] = listChannelsResponse.channels;

        // A channel is listed by its id and also has an alias id
        const listing = list.map(([id, alias, key]) => ({
          ...listChannelsResponse.channels[0],
          alias_scids: [alias.number],
          chan_id: id.number,
          remote_pubkey: key || remote_pubkey,
        }));

        // The channels can be asked for by the key of their peer
        const channels = listing.filter(channel => {
          return !peer || channel.remote_pubkey === peer.toString('hex');
        });

        // Exit early when listing the channels again takes a while
        if (!!overrides.is_relisting_slow && listed.length > 1) {
          return setTimeout(() => cbk(null, {channels}), 10);
        }

        return cbk(null, {channels});
      },
      getChanInfo: ({chan_id}, cbk) => {
        // Exit early when the channel is not known
        if (!channelKeys[chan_id]) {
          return cbk('err');
        }

        const [node1, node2] = channelKeys[chan_id];

        return cbk(null, {
          ...chanInfoResponse,
          channel_id: chan_id,
          node1_pub: node1,
          node2_pub: node2,
        });
      },
      getInfo: ({}, cbk) => {
        // Exit early when getting the wallet info should fail
        if (!!overrides.is_info_failing) {
          return cbk('err');
        }

        // The local node is one of the nodes in every channel
        const info = {
          ...getInfoResponse,
          block_hash: makeHash(getInfoResponse.block_height).toString('hex'),
          identity_pubkey: me,
        };

        // A block header can have a time that is an hour ahead of the clock
        if (!!overrides.is_header_ahead) {
          info.best_header_timestamp = Math.round(Date.now() / 1e3) + 3600;
        }

        // Exit early when the wallet info takes a while to return
        if (!!overrides.is_info_slow) {
          return setTimeout(() => cbk(null, info), 20);
        }

        return cbk(null, info);
      },
    },
    router: {
      htlcInterceptor: ({}) => makeSubscription({
        delay: 50,
        emit: (overrides.requests || [[in1, out1]]).map(n => {
          return !n || n === 'error' ? n : makeForwardRequest(n);
        }),
        err: !!overrides.is_write_failing ? 'err' : undefined,
      }),
      subscribeHtlcEvents: ({}) => makeSubscription({
        delay: 1,
        emit: (overrides.htlcs || []).map(n => {
          return n === 'error' ? n : makeHtlcEvent(n);
        }),
      }),
    },
  };
};

const makeArgs = overrides => {
  const args = {lnd: makeLnd({})};

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

const rejected = ([inbound, outbound], reason) => ({
  rejected: {
    in_channel: inbound.channel,
    out_channel: outbound.channel,
    out_public_key: isKey(outbound) ? outbound : undefined,
    reject_reason: reason,
  },
});

const pair = {inbound_peer: alice, outbound_peer: bob};

const writeErr = [
  503,
  'UnexpectedErrorWritingForwardResolution',
  {err: 'err'},
];

const pendingHtlcs = [
  {id: '1', type: 'SEND'},
  {id: '1', type: 'RECEIVE'},
  {id: '0', out: '3', type: 'FORWARD'},
  {id: '3', out: '0', type: 'FORWARD'},
  {id: '1', type: 'FORWARD'},
  {id: '2', type: 'FORWARD'},
  {id: '2', type: 'settle'},
];

const tests = [
  {
    args: makeArgs({only_allow: [pair], only_disallow: [pair]}),
    description: 'Either an allow list or a disallow list is expected',
    error: 'ExpectedEitherAllowOrDisallowPairsToEnforceForwardRules',
  },
  {
    args: makeArgs({only_allow: pair}),
    description: 'An allow list is expected to be an array',
    error: 'ExpectedArrayOfOnlyAllowPairs',
  },
  {
    args: makeArgs({only_disallow: pair}),
    description: 'A disallow list is expected to be an array',
    error: 'ExpectedArrayOfOnlyDisallowPairs',
  },
  {
    args: makeArgs({only_allow: []}),
    description: 'An allow list is expected to have pairs',
    error: 'ExpectedOnlyAllowPairsToEnforceForwardRequestRules',
  },
  {
    args: makeArgs({only_disallow: []}),
    description: 'A disallow list is expected to have pairs',
    error: 'ExpectedOnlyDisallowPairsToEnforceForwardRequestRules',
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'An lnd object is required to enforce forward rules',
    error: 'ExpectedLndToEnforceForwardRequestRules',
  },
  {
    args: makeArgs({only_disallow: [{inbound_peer: alice}]}),
    description: 'A pair is expected to have both peer public keys',
    error: 'ExpectedPeerPublicKeysInForwardRequestRulePairs',
  },
  {
    args: makeArgs({stop_channels: in1.channel}),
    description: 'A stop channels list is expected to be an array',
    error: 'ExpectedArrayOfStopChannelsToEnforceForwardRules',
  },
  {
    args: makeArgs({stop_channels: [in1.number]}),
    description: 'Stop channels are expected to be standard format ids',
    error: 'ExpectedStandardFormatChannelIdsInStopChannels',
  },
  {
    args: makeArgs({max_new_pending_per_hour: NaN}),
    description: 'A max new pending per hour is expected to be a number',
    error: 'ExpectedMaxNewPendingPerHourNumberToEnforceRules',
  },
  {
    args: makeArgs({max_seconds_since_last_block: '60'}),
    description: 'A max seconds since last block is expected to be a number',
    error: 'ExpectedMaxSecondsSinceLastBlockNumberToEnforceRules',
  },
  {
    args: makeArgs({min_activation_age: -1}),
    description: 'A min activation age is expected to not be negative',
    error: 'ExpectedMinActivationAgeNumberToEnforceForwardRules',
  },
  {
    args: makeArgs({}),
    description: 'Forwards are accepted when there are no rules',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({blocks: ['error']}),
      max_seconds_since_last_block: 60,
    }),
    description: 'A blocks subscription error is emitted',
    expected: [{
      error: [
        503,
        'UnexpectedErrorInBlocksSubscription',
        {err: [503, 'UnexpectedErrInBlocksSubscription', {err: 'err'}]},
      ],
    }],
  },
  {
    args: makeArgs({
      lnd: makeLnd({blocks: [200], is_info_failing: true, requests: []}),
      min_activation_age: 1,
    }),
    description: 'A failure to get wallet info on a new block is emitted',
    expected: [{error: [503, 'GetWalletInfoErr', {err: 'err'}]}],
  },
  {
    args: makeArgs({
      lnd: makeLnd({is_info_failing: true}),
      max_seconds_since_last_block: 60,
    }),
    description: 'A forward is rejected when chain info cannot be found',
    expected: [
      rejected([in1, out1], 'FailedToGetWalletInfoForChainConstraints'),
      {error: [503, 'FailedToGetWalletInfoForChainConstraints']},
    ],
  },
  {
    args: makeArgs({max_seconds_since_last_block: 60}),
    description: 'A forward is rejected when the last block is too old',
    expected: [rejected([in1, out1], 'LastBlockReceivedTooLongAgo')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({blocks: [200, 201]}),
      max_seconds_since_last_block: 60,
    }),
    description: 'A forward is accepted when the last block is recent',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [getInfoResponse.block_height],
        blocks_delay: 52,
        requests: [[in1, out1], [in1, out1]],
      }),
      max_seconds_since_last_block: 60,
    }),
    description: 'The current tip sent on subscribing is not a new block',
    expected: [
      rejected([in1, out1], 'LastBlockReceivedTooLongAgo'),
      rejected([in1, out1], 'LastBlockReceivedTooLongAgo'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [
          getInfoResponse.block_height,
          [getInfoResponse.block_height, 9],
        ],
      }),
      max_seconds_since_last_block: 60,
    }),
    description: 'A different block at the height of the tip is a new block',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({is_header_ahead: true, requests: spaced}),
      max_seconds_since_last_block: 0.02,
    }),
    description: 'A block header time ahead of the clock is not trusted',
    expected: [rejected([in1, out1], 'LastBlockReceivedTooLongAgo')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [200, 201],
        blocks_delay: 52,
        is_info_slow: true,
      }),
      max_seconds_since_last_block: 60,
    }),
    description: 'A late wallet info result does not replace a newer block',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({blocks: [200, 201], is_info_slow: true}),
      max_seconds_since_last_block: 60,
    }),
    description: 'A new block during the wallet info lookup is the latest',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        is_write_failing: true,
        requests: [[in1, out1], [in1, out1]],
      }),
    }),
    description: 'A failure to accept a forward is emitted',
    expected: [
      {error: [503, 'FailedToAcceptForwardRequest', {err: writeErr}]},
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        is_write_failing: true,
        requests: [[in1, out1], [in1, out1]],
      }),
      max_new_pending_per_hour: 0,
    }),
    description: 'A failure to reject a forward is emitted',
    expected: [
      {error: [503, 'FailedToRejectForwardRequest', {err: writeErr}]},
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({is_info_slow: true, requests: [[in1, out1], 'error']}),
      only_allow: [pair],
    }),
    description: 'A forward that is held when the requests end is not emitted',
    expected: [
      {error: [503, 'UnexpectedErrorInForwardInterceptor', {err: 'err'}]},
    ],
  },
  {
    args: makeArgs({lnd: makeLnd({requests: ['error']})}),
    description: 'A forward requests subscription error is emitted',
    expected: [
      {error: [503, 'UnexpectedErrorInForwardInterceptor', {err: 'err'}]},
    ],
  },
  {
    args: makeArgs({stop_channels: [in1.channel]}),
    description: 'A forward is rejected when inbound is on the stop list',
    expected: [rejected([in1, out1], 'InboundChannelDeniedDueToStopList')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, out1], [in1, out1], [in1, out4]]}),
      stop_channels: [out3.channel],
    }),
    description: 'A forward is rejected when outbound is to a stopped peer',
    expected: [
      rejected([in1, out1], 'OutboundChannelDeniedDueToStopList'),
      rejected([in1, out1], 'OutboundChannelDeniedDueToStopList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, bob], [in1, carol]]}),
      stop_channels: [out3.channel],
    }),
    description: 'A forward to a peer is rejected when the peer is stopped',
    expected: [rejected([in1, bob], 'OutboundChannelDeniedDueToStopList')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        channels: [[out4, out3], [in1, in2]],
        requests: [[in1, out4], [in1, out4]],
      }),
      stop_channels: [in2.channel],
    }),
    description: 'A forward is rejected when inbound has a stopped other id',
    expected: [
      rejected([in1, out4], 'InboundChannelDeniedDueToStopList'),
      rejected([in1, out4], 'InboundChannelDeniedDueToStopList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        channels: [[out1, unknown]],
        requests: [[in1, out1], [in1, out4], [in1, unknown]],
      }),
      stop_channels: [unknown.channel],
    }),
    description: 'A stop channel alias that is not in the graph is resolved',
    expected: [
      rejected([in1, out1], 'OutboundChannelDeniedDueToStopList'),
      rejected([in1, unknown], 'OutboundChannelDeniedDueToStopList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        channel_lists: [[[in1, in2]], [[in1, in2], [out4, unknown]]],
        requests: [[in1, unknown], [in1, other]],
      }),
      stop_channels: [out1.channel],
    }),
    description: 'Channels are listed again for a new outbound channel alias',
    expected: [
      rejected(
        [in1, other],
        'FailedToFindChannelDetailsForReferencedStopChannel'
      ),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        channel_lists: [[[in1, in2]], [[in1, in2], [out4, unknown]]],
        is_relisting_slow: true,
        requests: [[in1, in2], [in1, unknown], [in1, unknown]],
      }),
      stop_channels: [out1.channel],
    }),
    description: 'Forwards at the same time share a listing of the channels',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({is_channels_failing: true}),
      stop_channels: [],
    }),
    description: 'An empty stop list does not look up channels',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({is_channels_failing: true}),
      stop_channels: [out4.channel],
    }),
    description: 'A forward is rejected when channels cannot be listed',
    expected: [
      rejected(
        [in1, out1],
        'FailedToFindChannelDetailsForReferencedStopChannel'
      ),
    ],
  },
  {
    args: makeArgs({stop_channels: [unknown.channel]}),
    description: 'A forward is rejected when a stop channel is not found',
    expected: [
      rejected(
        [in1, out1],
        'FailedToFindChannelDetailsForReferencedStopChannel'
      ),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, out1], [in2, out2], [in1, out4]]}),
      only_allow: [pair],
    }),
    description: 'A forward is rejected when not on the allow list',
    expected: [rejected([in1, out4], 'RoutingPairNotDeclaredInOnlyAllowList')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, bob], [in1, carol]]}),
      only_allow: [pair],
    }),
    description: 'A forward to a peer is matched to the allow list',
    expected: [
      rejected([in1, carol], 'RoutingPairNotDeclaredInOnlyAllowList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, out1], [in1, out4]]}),
      only_disallow: [pair],
    }),
    description: 'A forward is rejected when on the disallow list',
    expected: [rejected([in1, out1], 'RoutingPairSpecifiedInDenyForwardsList')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, out4]]}),
      only_disallow: [{
        inbound_peer: alice,
        outbound_peer: carol.toUpperCase(),
      }],
    }),
    description: 'A disallow list pair can have upper case public keys',
    expected: [
      rejected([in1, out4], 'RoutingPairSpecifiedInDenyForwardsList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, in2], [in2, in1]]}),
      only_disallow: [{inbound_peer: alice, outbound_peer: alice}],
    }),
    description: 'A forward back to the inbound peer can be disallowed',
    expected: [
      rejected([in1, in2], 'RoutingPairSpecifiedInDenyForwardsList'),
      rejected([in2, in1], 'RoutingPairSpecifiedInDenyForwardsList'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({channels: [[in1, alias]], requests: [[alias, out1]]}),
      only_allow: [pair],
    }),
    description: 'A pair is matched for a channel that is known by an alias',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, unknown]]}),
      only_allow: [pair],
    }),
    description: 'A forward is rejected when a pair channel is not found',
    expected: [
      rejected(
        [in1, unknown],
        'FailedToFindChannelDetailsForReferencedChannel'
      ),
    ],
  },
  {
    args: makeArgs({max_new_pending_per_hour: 0}),
    description: 'A forward is rejected when no new HTLCs are allowed',
    expected: [rejected([in1, out1], 'NoNewHtlcsAccepted')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({htlcs: ['error']}),
      max_new_pending_per_hour: 1,
    }),
    description: 'A forwards subscription error is emitted',
    expected: [{error: 'err'}],
  },
  {
    args: makeArgs({max_new_pending_per_hour: 1}),
    description: 'A forward is accepted when no HTLCs are pending',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({htlcs: pendingHtlcs}),
      max_new_pending_per_hour: 1,
    }),
    description: 'A forward is rejected when too many HTLCs are pending',
    expected: [rejected([in1, out1], 'TooManyNewPendingHtlcsInThePastHour')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({htlcs: pendingHtlcs}),
      max_new_pending_per_hour: 2,
    }),
    description: 'A forward is accepted when few HTLCs are pending',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({requests: [[in1, out1], [in1, out1]]}),
      max_new_pending_per_hour: 1,
    }),
    description: 'An accepted forward counts as pending right away',
    expected: [
      rejected([in1, out1], 'TooManyNewPendingHtlcsInThePastHour'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({htlcs: [{id: '1', ns: '1', type: 'FORWARD'}]}),
      max_new_pending_per_hour: 1,
    }),
    description: 'A forward is accepted when pending HTLCs are not new',
    expected: [],
  },
  {
    args: makeArgs({lnd: makeLnd({blocks: [104]}), min_activation_age: 6}),
    description: 'A forward is rejected when a channel is not activated yet',
    expected: [
      rejected([in1, out1], 'WaitingForChannelConfirmationActivation'),
    ],
  },
  {
    args: makeArgs({lnd: makeLnd({blocks: [1000]}), min_activation_age: 6}),
    description: 'A forward is accepted when channels are activated',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [1000],
        channels: [[in1, alias]],
        requests: [[alias, out1]],
      }),
      min_activation_age: 6,
    }),
    description: 'A channel known by an alias is activated by its channel id',
    expected: [],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [110],
        channels: [
          [out4, unknown, carol],
          [out1, other, bob],
          [out2, alias, bob],
        ],
        requests: [[in1, bob], [in1, carol], [in1, alice]],
      }),
      min_activation_age: 6,
    }),
    description: 'A forward to a peer needs an activated peer channel',
    expected: [
      rejected([in1, carol], 'WaitingForChannelConfirmationActivation'),
      rejected([in1, alice], 'WaitingForChannelConfirmationActivation'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [110],
        channel_lists: [
          [[out1, other, bob], [out4, alias, bob]],
          [[out1, other, bob], [out4, alias, bob]],
          [[out4, alias, bob]],
        ],
        requests: [[in1, bob], [in1, bob]],
      }),
      min_activation_age: 6,
    }),
    description: 'A forward to a peer is rejected after an old channel closes',
    expected: [
      rejected([in1, bob], 'WaitingForChannelConfirmationActivation'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [1000],
        channels: [[out1, other, bob]],
        is_relisting_slow: true,
        requests: [[in1, bob], [in1, bob]],
      }),
      max_new_pending_per_hour: 1,
      min_activation_age: 6,
    }),
    description: 'Forwards to a peer at the same time count as pending',
    expected: [
      rejected([in1, bob], 'TooManyNewPendingHtlcsInThePastHour'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        channels: [[out1, other, bob]],
        is_header_ahead: true,
        is_relisting_slow: true,
        requests: [[in1, bob]],
      }),
      max_seconds_since_last_block: 0.005,
      min_activation_age: 6,
    }),
    description: 'The last block is checked after peer channels are listed',
    expected: [rejected([in1, bob], 'LastBlockReceivedTooLongAgo')],
  },
  {
    args: makeArgs({
      lnd: makeLnd({
        blocks: [1000],
        is_peer_channels_failing: true,
        requests: [[in1, bob]],
      }),
      min_activation_age: 6,
    }),
    description: 'A forward is rejected when peer channels cannot be listed',
    expected: [
      rejected([in1, bob], 'FailedToFindChannelDetailsForActivationAge'),
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({blocks: [1000], is_channels_failing: true}),
      min_activation_age: 6,
    }),
    description: 'A forward is rejected when channel ids cannot be listed',
    expected: [
      rejected([in1, out1], 'FailedToFindChannelDetailsForActivationAge'),
    ],
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      throws(() => enforceRules(args), new Error(error), 'Got expected err');
    } else {
      const events = [];
      const sub = enforceRules(args);

      sub.on('error', error => events.push({error}));
      sub.on('rejected', rejected => events.push({rejected}));

      // Wait for the forward requests to be processed
      await delay(100);

      sub.removeAllListeners();

      deepEqual(events, expected, 'Got expected events');
    }

    return;
  });
});
