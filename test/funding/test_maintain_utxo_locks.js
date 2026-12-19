const {makeLnd} = require('mock-lnd');
const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {maintainUtxoLocks} = require('./../../');

const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const method = maintainUtxoLocks;
const msPerDay = 1000 * 60 * 60 * 24;
const overrideKeys = ['is_lasting', 'is_locked', 'lock_id', 'reserved_id'];

const makeArgs = overrides => {
  const leased = [];
  const lnd = makeLnd({});
  const requests = [];

  const lock = {};

  // A lock to replace expires soon, a lock to extend is too far away. Tests
  // are made before they run, so the time starts when the expiry is first read
  const expiry = () => {
    const expires = Date.now() + (!overrides.lock_id ? 50 : msPerDay);

    lock.expires = lock.expires || expires;

    return lock.expires;
  };

  lnd.default.getTransactions = ({start_height}, cbk) => {
    requests.push({});

    // Confirmed transactions are not returned for a negative start height
    if (start_height < Number()) {
      return cbk(null, {transactions: []});
    }

    if (requests.length === 1) {
      return cbk('err');
    }

    if (requests.length < 3) {
      return cbk(null, {transactions: []});
    }

    // The transaction confirms after the input is locked again
    if (!leased.length) {
      return cbk(null, {transactions: []});
    }

    // A lock with no expiry is held for a while before the confirmation
    if (!!overrides.is_lasting && requests.length < 6) {
      return cbk(null, {transactions: []});
    }

    const transaction = {
      amount: '1',
      block_hash: Buffer.alloc(32).toString('hex'),
      block_height: 1,
      dest_addresses: ['address'],
      num_confirmations: 1,
      previous_outpoints: [],
      time_stamp: '1',
      total_fees: '1',
      tx_hash: Buffer.alloc(32).toString('hex'),
    };

    return cbk(null, {transactions: [transaction]});
  };

  const leases = [];

  lnd.wallet.leaseOutput = ({id}, cbk) => {
    leases.push({});

    // The first request to LND fails for a reason that does not last
    if (leases.length === 1) {
      return cbk('err');
    }

    const reserved = overrides.reserved_id || '';

    // LND never takes or extends a lock under an id that it reserves
    if (!!reserved && id.equals(hexAsBuffer(reserved))) {
      return cbk('err');
    }

    // LND only extends a lock for the id that is holding the lock
    if (!!overrides.lock_id && !id.equals(hexAsBuffer(overrides.lock_id))) {
      return cbk('err');
    }

    // A new lock can only be taken after the lock that is held expires
    if (!overrides.lock_id && !!overrides.is_locked && Date.now() < expiry()) {
      return cbk('err');
    }

    leased.push({});

    // Extending a lock that has no expiry leaves it with no expiry
    if (!!overrides.is_lasting) {
      return cbk(null, {no_expiry: true});
    }

    return cbk(null, {expiration: '1'});
  };

  const args = {
    lnd,
    id: Buffer.alloc(32).toString('hex'),
    inputs: [{
      transaction_id: Buffer.alloc(32).toString('hex'),
      transaction_vout: 0,
    }],
    interval: 1,
  };

  Object.keys(overrides)
    .filter(k => !overrideKeys.includes(k))
    .forEach(k => args[k] = overrides[k]);

  const lockId = overrides.lock_id || overrides.reserved_id;

  // Exit early when the input is not already locked
  if (!lockId && !overrides.is_locked) {
    return args;
  }

  // The input is locked under the id until the lock expires
  args.inputs = args.inputs.map(input => ({
    get lock_expires_at() {
      // Exit early when the lock has no expiry date
      if (!!overrides.is_lasting) {
        return undefined;
      }

      return new Date(expiry()).toISOString();
    },
    lock_id: lockId,
    transaction_id: input.transaction_id,
    transaction_vout: input.transaction_vout,
  }));

  return args;
};

const tests = [
  {
    args: makeArgs({id: undefined}),
    description: 'A tx id is required.',
    error: [400, 'ExpectedTransactionIdToMaintainUtxoLocks'],
  },
  {
    args: makeArgs({inputs: undefined}),
    description: 'UTXO inputs required.',
    error: [400, 'ExpectedArrayOfInputsToMaintainUtxoLocks'],
  },
  {
    args: makeArgs({interval: undefined}),
    description: 'A relock interval is required.',
    error: [400, 'ExpectedRelockIntervalToMaintainUtxoLocks'],
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'An authenticated lnd object is required.',
    error: [400, 'ExpectedAuthenticatedLndToMaintainUtxoLocks'],
  },
  {
    args: makeArgs({}),
    description: 'Maintained UTXO locks',
  },
  {
    args: makeArgs({lock_id: Buffer.alloc(32, 1).toString('hex')}),
    description: 'A lock that fails to extend is tried again without waiting',
  },
  {
    args: makeArgs({
      is_lasting: true,
      lock_id: Buffer.alloc(32, 1).toString('hex'),
    }),
    description: 'A lock that has no expiry is kept under its id',
  },
  {
    args: makeArgs({
      is_locked: true,
      reserved_id: Buffer.alloc(32, 2).toString('hex'),
    }),
    description: 'A lock under a reserved id is replaced when it expires',
  },
  {
    args: makeArgs({is_locked: true}),
    description: 'A lock without a known id is replaced when it expires',
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(method(args), error, 'Got expected error');
    } else {
      const got = await method(args);

      deepEqual(got, expected, 'Got expected result');
    }

    return;
  });
});
