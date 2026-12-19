const asyncAuto = require('async/auto');
const asyncEach = require('async/each');
const asyncUntil = require('async/until');
const {getChainTransactions} = require('ln-service');
const {getHeight} = require('ln-service');
const {lockUtxo} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const asOutpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const blockHeightBuffer = 144;
const currentDate = () => new Date().toISOString();
const {isArray} = Array;
const {max} = Math;
const {min} = Math;

/** Keep input locks alive while related transaction is not yet confirmed

  {
    id: <Transaction Id Hex String>
    inputs: [{
      [lock_expires_at]: <UTXO Lock Expires At ISO 8601 Date String>
      [lock_id]: <UTXO Lock Id Hex String>
      transaction_id: <Unspent Transaction Id Hex String>
      transaction_vout: <Unspent Transaction Output Index Number>
    }]
    interval: <Relock Interval Milliseconds Number>
    lnd: <Authenticated LND API Object>
  }

  @returns via cbk or Promise
*/
module.exports = ({id, inputs, interval, lnd}, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!id) {
          return cbk([400, 'ExpectedTransactionIdToMaintainUtxoLocks']);
        }

        if (!isArray(inputs)) {
          return cbk([400, 'ExpectedArrayOfInputsToMaintainUtxoLocks']);
        }

        if (!interval) {
          return cbk([400, 'ExpectedRelockIntervalToMaintainUtxoLocks']);
        }

        if (!lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndToMaintainUtxoLocks']);
        }

        return cbk();
      },

      // Get the starting height to avoid pulling too many chain transactions
      getHeight: ['validate', ({}, cbk) => getHeight({lnd}, cbk)],

      // Wait for the transaction to become confirmed
      unlockWhenConfirmed: ['getHeight', ({getHeight}, cbk) => {
        const start = getHeight.current_block_height - blockHeightBuffer;

        // A chain can be shorter than the buffer, there is no negative height
        const after = max(start, Number());
        const locks = {};

        return asyncUntil(
          // Stop when the transaction is confirmed
          cbk => {
            return getChainTransactions({after, lnd}, (err, res) => {
              if (!!err) {
                return cbk();
              }

              const tx = res.transactions.find(n => n.id === id);

              return cbk(null, !!tx && tx.is_confirmed);
            });
          },
          // Lock all the inputs to extend their lock timers
          cbk => {
            const expiring = [];

            return asyncEach(inputs, (input, cbk) => {
              const lock = locks[asOutpoint(input)] || {
                lock_expires_at: input.lock_expires_at,
                lock_id: input.lock_id,
              };

              // Exit early when the lock does not expire
              if (!!lock.is_lasting) {
                return cbk();
              }

              const expiry = new Date(lock.lock_expires_at || currentDate());

              // A lock under an id that has no expiry date does not expire
              // by itself, it is kept under its id
              const isDateless = !!lock.lock_id && !lock.lock_expires_at;

              const isPast = !(expiry - new Date() > Number());

              const isExpired = !isDateless && isPast;

              // Exit early when a lock has no id to extend it with, a new
              // lock is taken when it expires
              if (!isExpired && !lock.lock_id) {
                expiring.push(expiry);

                return cbk();
              }

              return lockUtxo({
                lnd,
                // An expired lock is replaced by a new lock with a new id
                id: !isExpired ? lock.lock_id : undefined,
                transaction_id: input.transaction_id,
                transaction_vout: input.transaction_vout,
              },
              (err, res) => {
                // Exit early and ignore errors on lock attempt, the lock is
                // tried again without waiting on it, so other inputs relock
                if (!!err && !isExpired && !isDateless) {
                  // LND does not extend a lock under an id that it reserves,
                  // like the lock of a funded PSBT: it is replaced on expiry
                  expiring.push(expiry);
                }

                if (!!err) {
                  return cbk();
                }

                // Update the outpoint lock
                locks[asOutpoint(input)] = {
                  // Extending a lock that has no expiry returns no date
                  is_lasting: !res.expires_at,
                  lock_expires_at: res.expires_at,
                  lock_id: res.id,
                };

                return cbk();
              });
            },
            () => {
              // Wake up early to replace a lock at the time that it expires
              const waits = expiring.map(n => max(n - new Date(), Number()));

              return setTimeout(cbk, min(interval, ...waits));
            });
          },
          // All input transactions were confirmed
          cbk
        )
      }],
    },
    returnResult({reject, resolve}, cbk));
  });
};
