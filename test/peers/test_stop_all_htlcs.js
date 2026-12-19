const EventEmitter = require('node:events');
const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {listChannelsResponse} = require('./../fixtures');
const stopAllHtlcs = require('./../../peers/stop_all_htlcs');

const peer = Buffer.alloc(33, 2).toString('hex');
const otherPeer = Buffer.alloc(33, 3).toString('hex');

// Every channel with the peer also has an alias id: 1 has 101, 2 has 102
const aliasFor = id => (Number(id) + 100).toString();
const peerIds = ['1', '2', '101', '102'];

const makeChannel = id => ({
  ...listChannelsResponse.channels[0],
  alias_scids: [aliasFor(id)],
  chan_id: id,
  remote_pubkey: peer,
});

const makeForwardRequest = ({inbound, node, outbound}, id) => ({
  custom_records: {},
  incoming_amount_msat: '2000',
  incoming_circuit_key: {chan_id: inbound, htlc_id: id.toString()},
  incoming_expiry: 200,
  outgoing_amount_msat: '1000',
  outgoing_expiry: 100,
  outgoing_requested_chan_id: outbound,
  outgoing_requested_node_id: !node ? undefined : Buffer.from(node, 'hex'),
  payment_hash: Buffer.alloc(32),
});

const makeLnd = ({channels, delay, err, intercept, late, write}) => {
  let call = 0;

  return {
    default: {
      listChannels: ({}, cbk) => {
        // Exit early when getting channels should fail
        if (!!err) {
          return cbk(err);
        }

        const res = {channels: channels[call++].map(makeChannel)};

        // Exit early when the channels take a while to be returned
        if (!!delay) {
          return setTimeout(() => cbk(null, res), delay);
        }

        return cbk(null, res);
      },
    },
    router: {
      htlcInterceptor: ({}) => {
        const sub = new EventEmitter();

        // Forwards with the peer are rejected and others are accepted
        const requests = [
          {inbound: '1', outbound: '9'},
          {inbound: '9', outbound: '2'},
          {inbound: '9', outbound: '102'},
          {inbound: '8', outbound: '9'},
          {inbound: '8', node: peer, outbound: '9'},
          {inbound: '8', node: otherPeer, outbound: '9'},
        ];

        sub.cancel = () => {};

        // A forward with the peer is added to the channel when it is resumed
        sub.write = ({action, incoming_circuit_key}, cbk = () => {}) => {
          const request = requests[incoming_circuit_key.htlc_id];

          const {inbound, node, outbound} = request;

          // A forward can ask for the peer in place of a channel with it
          const isPeerChannel = [inbound, outbound].some(n => {
            return peerIds.includes(n);
          });

          const isPeer = isPeerChannel || node === peer;

          // Exit early when the write to the stream fails after a while
          if (!!write && !!late) {
            return setTimeout(() => cbk(write), late);
          }

          // Exit early when the write to the stream should fail
          if (!!write) {
            return cbk(write);
          }

          // Exit early when the forward resolved the way that it should
          if (isPeer === (action === 'FAIL')) {
            return cbk();
          }

          return sub.emit('error', 'UnexpectedForwardResolution');
        };

        // Exit early when the interception should fail
        if (!!intercept) {
          setTimeout(() => sub.emit('error', intercept), 10);

          return sub;
        }

        requests
          .map(makeForwardRequest)
          .forEach(request => setTimeout(() => sub.emit('data', request), 10));

        return sub;
      },
    },
  };
};

const makeArgs = overrides => {
  const args = {
    id: '0x0x1',
    ids: ['0x0x1'],
    lnd: makeLnd({channels: [['1', '2'], ['2']]}),
    peer,
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

const tests = [
  {
    args: makeArgs({id: undefined}),
    description: 'A channel id is required to stop HTLCs',
    error: [400, 'ExpectedChannelIdToStopHtlcsFor'],
  },
  {
    args: makeArgs({ids: undefined}),
    description: 'An array of peer channel ids is required to stop HTLCs',
    error: [400, 'ExpectedArrayOfChannelIdsToStopAllHtlcs'],
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'An lnd object is required to stop HTLCs',
    error: [400, 'ExpectedAuthenticatedLndToStopAllHtlcs'],
  },
  {
    args: makeArgs({peer: undefined}),
    description: 'A peer public key is required to stop HTLCs',
    error: [400, 'ExpectedPeerToStopAllHtlcsWith'],
  },
  {
    args: makeArgs({lnd: makeLnd({err: 'err'})}),
    description: 'A failure to get channels returns an error',
    error: [503, 'UnexpectedGetChannelsError', {err: 'err'}],
  },
  {
    args: makeArgs({
      lnd: makeLnd({channels: [['1'], ['1']], intercept: 'err'}),
    }),
    description: 'A failure to intercept forwards returns an error',
    error: [503, 'UnexpectedErrorStoppingAllHtlcs', {err: 'err'}],
  },
  {
    args: makeArgs({
      id: '0x0x101',
      lnd: makeLnd({channels: [['1'], ['1']], intercept: 'err'}),
    }),
    description: 'HTLCs stay stopped for a channel listed under another id',
    error: [503, 'UnexpectedErrorStoppingAllHtlcs', {err: 'err'}],
  },
  {
    args: makeArgs({lnd: makeLnd({channels: [['1'], ['1']], write: 'err'})}),
    description: 'A failure to resolve a forward returns an error',
    error: [
      503,
      'FailedToResolveForwardStoppingHtlcs',
      {err: [503, 'UnexpectedErrorWritingForwardResolution', {err: 'err'}]},
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({channels: [['2']], delay: 15, late: 20, write: 'err'}),
    }),
    description: 'A resolution that fails after the channel is gone is waited',
    error: [
      503,
      'FailedToResolveForwardStoppingHtlcs',
      {err: [503, 'UnexpectedErrorWritingForwardResolution', {err: 'err'}]},
    ],
  },
  {
    args: makeArgs({
      lnd: makeLnd({channels: [['1', '2'], ['2']], delay: 20}),
    }),
    description: 'Forwards wait for the ids of the channels with the peer',
  },
  {
    args: makeArgs({}),
    description: 'HTLCs are stopped until the channel is gone',
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(stopAllHtlcs(args), error, 'Got expected error');
    } else {
      deepEqual(await stopAllHtlcs(args), expected, 'Got expected result');
    }

    return;
  });
});
