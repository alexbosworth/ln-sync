const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {broadcastChainTransaction} = require('ln-service');
const {createChainAddress} = require('ln-service');
const {fundPsbt} = require('ln-service');
const {getChainTransactions} = require('ln-service');
const {getLockedUtxos} = require('ln-service');
const {getUtxos} = require('ln-service');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {lockUtxo} = require('ln-service');
const {signPsbt} = require('ln-service');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {setTimeout: delay} = require('node:timers/promises');

const {maintainUtxoLocks} = require('./../../');

const asOutpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const endMs = 1000 * 10;
const interval = 10;
const lockMs = 3000;
const maturityBlocks = 100;
const relockMs = 500;
const relockTimes = 40;
const times = 2000;
const tokens = 1e6;

return test('Maintain UTXO locks', async () => {
  const {kill, nodes} = await spawnLightningCluster({});

  const [{generate, lnd}] = nodes;

  try {
    // Make some coins
    await generate({count: maturityBlocks});

    // A UTXO to fund with, one to extend a lock on, and one to lock again
    const [funding, extending, relocking] = await asyncRetry({
      interval,
      times,
    },
    async () => {
      await generate({});

      const {utxos} = await getUtxos({lnd});

      const spendable = utxos.filter(n => {
        return n.confirmation_count >= maturityBlocks;
      });

      if (spendable.length < 3) {
        throw new Error('ExpectedThreeSpendableUtxos');
      }

      return spendable;
    });

    const expiresAt = new Date(Date.now() + lockMs).toISOString();

    // Take a lock that expires soon, to extend under the id of the lock
    const extend = await lockUtxo({
      lnd,
      expires_at: expiresAt,
      transaction_id: extending.transaction_id,
      transaction_vout: extending.transaction_vout,
    });

    // Take a lock that expires soon, to replace without the id of the lock
    const relock = await lockUtxo({
      lnd,
      expires_at: expiresAt,
      transaction_id: relocking.transaction_id,
      transaction_vout: relocking.transaction_vout,
    });

    // Fund a transaction, LND locks its input under an id that it reserves
    const funded = await fundPsbt({
      lnd,
      inputs: [{
        transaction_id: funding.transaction_id,
        transaction_vout: funding.transaction_vout,
      }],
      outputs: [{
        tokens,
        address: (await createChainAddress({lnd})).address,
      }],
    });

    const [reserved] = funded.inputs;
    const {transaction} = await signPsbt({lnd, psbt: funded.psbt});

    const {id} = idForTransaction({transaction});

    // Keep all of the locks until the transaction confirms
    const maintaining = maintainUtxoLocks({
      id,
      lnd,
      inputs: [
        reserved,
        {
          lock_expires_at: extend.expires_at,
          lock_id: extend.id,
          transaction_id: extending.transaction_id,
          transaction_vout: extending.transaction_vout,
        },
        {
          lock_expires_at: relock.expires_at,
          transaction_id: relocking.transaction_id,
          transaction_vout: relocking.transaction_vout,
        },
      ],
      interval: relockMs,
    });

    // Wait for the locks that expire soon to be extended and to be replaced
    const checking = asyncRetry({
      interval: relockMs,
      times: relockTimes,
    },
    async () => {
      const {utxos} = await getLockedUtxos({lnd});

      const extended = utxos.find(n => {
        return asOutpoint(n) === asOutpoint(extending);
      });

      const replaced = utxos.find(n => {
        return asOutpoint(n) === asOutpoint(relocking);
      });

      if (!extended || extended.lock_expires_at <= extend.expires_at) {
        throw new Error('ExpectedLockExtendedBeforeItExpires');
      }

      if (!replaced || replaced.lock_id === relock.id) {
        throw new Error('ExpectedLockReplacedAfterItExpires');
      }

      return {extended, utxos};
    });

    // A failed check waits, the transaction still has to confirm so that the
    // maintaining of the locks ends and nothing is left running
    const [checked] = await Promise.allSettled([checking]);

    // Confirm the transaction, which ends the maintaining of the locks
    await broadcastChainTransaction({lnd, transaction});

    await asyncRetry({interval, times}, async () => {
      await generate({});

      const {transactions} = await getChainTransactions({lnd});

      if (!transactions.find(n => n.id === id && !!n.is_confirmed)) {
        throw new Error('ExpectedConfirmedTransaction');
      }
    });

    const ending = new AbortController();

    // The maintaining of the locks ends soon after the transaction confirms
    const isEnded = await Promise.race([
      maintaining.then(() => true),
      delay(endMs, false, {signal: ending.signal}),
    ]);

    ending.abort();

    deepEqual(isEnded, true, 'Maintaining locks ends after confirmation');

    // Exit early with the failure when the locks were not as expected
    if (checked.status === 'rejected') {
      throw checked.reason;
    }

    const locks = checked.value;

    deepEqual(locks.extended.lock_id, extend.id, 'Lock extends under its id');

    deepEqual(
      !!locks.utxos.find(n => asOutpoint(n) === asOutpoint(reserved)),
      true,
      'Input stays locked when LND does not extend its reserved lock'
    );
  } catch (err) {
    deepEqual(err, null, 'Expected no error');
  } finally {
    await kill({});
  }

  return;
});
