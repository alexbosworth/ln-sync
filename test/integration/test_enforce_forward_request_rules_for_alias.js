const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {createChainAddress} = require('ln-service');
const {createInvoice} = require('ln-service');
const {deleteForwardingReputations} = require('ln-service');
const {getChannels} = require('ln-service');
const {openChannel} = require('ln-service');
const {pay} = require('ln-service');
const {sendToChainAddress} = require('ln-service');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {enforceForwardRequestRules} = require('./../../');

const capacity = 1e6;
const interval = 100;
const maturityBlocks = 100;
const pathfindingTimeoutMs = 1000 * 10;
const privateCapacity = 5e5;
const size = 3;
const stageMs = 1000 * 60;
const times = 2000;
const tokens = 100;

return test('Request rules are enforced for a channel alias', async () => {
  // The cluster does not open the channels, it waits on the policies of the
  // channels by their ids and nodes that use aliases may not have these
  const {kill, nodes} = await spawnLightningCluster({
    size,
    // Nodes use an alias for a private channel in the hints of an invoice
    lnd_configuration: ['--protocol.option-scid-alias'],
  });

  const [{generate, id, lnd}, target, remote] = nodes;

  // Collect rule enforcement errors so a failure is not hidden by teardown
  const errors = [];

  // Try a stage until it works, giving up when it takes too long
  const attempt = async (stage, task) => {
    const end = Date.now() + stageMs;

    try {
      return await asyncRetry({
        interval,
        times,
        errorFilter: () => Date.now() < end,
      },
      task);
    } catch (err) {
      throw [503, stage, {err}];
    }
  };

  // Pay remote over the private channel, as it is hinted in the invoice
  const payRemote = async () => {
    const {request} = await createInvoice({
      tokens,
      is_including_private_channels: true,
      lnd: remote.lnd,
    });

    await deleteForwardingReputations({lnd});

    // A forward that is not resolved fails the payment after a short while
    return await pay({
      lnd,
      request,
      pathfinding_timeout: pathfindingTimeoutMs,
    });
  };

  try {
    // Make some coins
    await generate({count: maturityBlocks});

    // Send coins to target to open a channel with
    await sendToChainAddress({
      lnd,
      address: (await createChainAddress({lnd: target.lnd})).address,
      tokens: capacity,
    });

    // Control opens a channel to target
    await attempt('FailedToOpenChannelToTarget', async () => {
      await generate({});

      await openChannel({
        lnd,
        local_tokens: capacity,
        partner_public_key: target.id,
        partner_socket: target.socket,
      });
    });

    // Target opens a private channel to remote
    await attempt('FailedToOpenPrivateChannelToRemote', async () => {
      await generate({});

      await openChannel({
        is_private: true,
        lnd: target.lnd,
        local_tokens: privateCapacity,
        partner_public_key: remote.id,
        partner_socket: remote.socket,
      });
    });

    // Wait for a payment to go over both channels
    await attempt('FailedToPayOverPrivateChannelWithoutRules', async () => {
      await generate({});

      await payRemote();
    });

    const [channel] = (await getChannels({
      lnd: target.lnd,
      partner_public_key: remote.id,
    })).channels;

    deepEqual(!!channel.other_ids.length, true, 'Private channel has alias');

    // A stopped channel is stopped when a forward asks for its alias
    {
      const sub = enforceForwardRequestRules({
        lnd: target.lnd,
        stop_channels: [channel.id],
      });

      const rejection = [];

      sub.on('error', err => errors.push(err));
      sub.on('rejected', rejected => rejection.push(rejected));

      const isPaid = await payRemote().then(() => true, () => false);

      deepEqual(isPaid, false, 'Payment over a stopped channel fails');

      const [rejected] = rejection;

      deepEqual(
        channel.other_ids.includes(rejected.out_channel),
        true,
        'Forward asks for the private channel by its alias'
      );

      deepEqual(
        rejected.reject_reason,
        'OutboundChannelDeniedDueToStopList',
        'Stop list applies to the alias of a stopped channel'
      );

      sub.removeAllListeners();
    }

    // An allowed pair is allowed when a forward asks for an alias
    {
      const sub = enforceForwardRequestRules({
        lnd: target.lnd,
        only_allow: [{inbound_peer: id, outbound_peer: remote.id}],
      });

      const rejection = [];

      sub.on('error', err => errors.push(err));
      sub.on('rejected', rejected => rejection.push(rejected));

      await attempt('FailedToPayAllowedPairOverAlias', payRemote);

      deepEqual(rejection, [], 'Allow list applies to the alias of a channel');

      sub.removeAllListeners();
    }

    // A confirmed channel is activated when a forward asks for its alias
    {
      const sub = enforceForwardRequestRules({
        lnd: target.lnd,
        min_activation_age: 1,
      });

      const rejection = [];

      sub.on('error', err => errors.push(err));
      sub.on('rejected', rejected => rejection.push(rejected));

      await attempt('FailedToPayActivatedChannelOverAlias', payRemote);

      deepEqual(rejection, [], 'Activation age is not the age of the alias');

      sub.removeAllListeners();
    }

    deepEqual(errors, [], 'Expected no rule enforcement errors');
  } catch (err) {
    deepEqual(err, null, 'Expected no error');
  } finally {
    await kill({});
  }

  return;
});
