const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const asyncAuto = require('async/auto');
const asyncRetry = require('async/retry');
const {closeChannel} = require('ln-service');
const {createInvoice} = require('ln-service');
const {deleteForwardingReputations} = require('ln-service');
const {pay} = require('ln-service');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {stopAllHtlcs} = require('./../../');

const capacity = 1e6;
const interval = 100;
const privateCapacity = 5e5;
const size = 3;
const times = 2000;
const tokens = 10;

return test('Stop all HTLCs', async () => {
  // Control has a channel to target, target has a private channel to remote
  const {channels, kill, nodes} = await spawnLightningCluster({
    size,
    channels: [{capacity}, {capacity: privateCapacity, is_private: true}],
  });

  const [{id}] = channels;
  const [control, target, remote] = nodes;

  const {generate, lnd} = control;

  try {
    // Wait for a payment to go over both channels
    await asyncRetry({interval, times}, async () => {
      await generate({});

      const {request} = await createInvoice({
        tokens,
        is_including_private_channels: true,
        lnd: remote.lnd,
      });

      await deleteForwardingReputations({lnd});

      await pay({lnd, request});
    });

    await asyncAuto({
      // Stop the HTLCs
      stop: async () => {
        return await stopAllHtlcs({
          id,
          ids: [id],
          lnd: target.lnd,
          peer: control.id,
        });
      },

      // Attempt an HTLC and get denied
      attempt: async () => {
        const {request} = await createInvoice({
          tokens,
          is_including_private_channels: true,
          lnd: remote.lnd,
        });

        await deleteForwardingReputations({lnd});

        // The payment is stopped, so paying is expected to fail
        const isPaid = await pay({lnd, request}).then(() => true, () => false);

        deepEqual(isPaid, false, 'Expected attempt is rejected');

        return;
      },

      // HTLC stopping will halt when the channel closes
      end: ['attempt', async () => {
        return await closeChannel({id, is_force_close: true, lnd: target.lnd});
      }],
    });
  } catch (err) {
    deepEqual(err, null, 'Expected no error');
  } finally {
    await kill({});
  }

  return;
});
