const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const asyncAuto = require('async/auto');
const asyncRetry = require('async/retry');
const {getChannel} = require('ln-service');
const {getChannels} = require('ln-service');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {updateChannelFee} = require('./../../');

const capacity = 1e6;
const interval = 10;
const size = 2;
const times = 2000;

return test('Update a channel fee', async () => {
  // Control opens a channel to the target
  const {channels, kill, nodes} = await spawnLightningCluster({
    capacity,
    size,
  });

  const [channelOpen] = channels;
  const [, target] = nodes;

  const expected = {
    base_fee_mtokens: '2000',
    cltv_delta: 144,
    fee_rate: 1000,
    inbound_base_discount_mtokens: '0',
    inbound_rate_discount: 0,
    is_disabled: false,
    max_htlc_mtokens: '1000000',
    min_htlc_mtokens: '10000',
    public_key: target.id,
  };

  try {
    // Update the channel with a new routing fee
    await asyncRetry({interval, times}, async () => {
      // Set the channel fees
      await updateChannelFee({
        base_fee_mtokens: expected.base_fee_mtokens,
        cltv_delta: expected.cltv_delta,
        fee_rate: expected.fee_rate,
        from: target.id,
        lnd: target.lnd,
        max_htlc_mtokens: expected.max_htlc_mtokens,
        min_htlc_mtokens: expected.min_htlc_mtokens,
        transaction_id: channelOpen.transaction_id,
        transaction_vout: channelOpen.transaction_vout,
      });
    });

    const [channel] = (await getChannels({lnd: target.lnd})).channels;

    const {policies} = await getChannel({lnd: target.lnd, id: channel.id});

    const policy = policies.find(n => n.public_key === target.id);

    expected.updated_at = policy.updated_at;

    deepEqual(policy, expected, 'Got expected policy updates');
  } catch (err) {
    deepEqual(err, null, 'Expected no error');
  } finally {
    await kill({});
  }

  return;
});
