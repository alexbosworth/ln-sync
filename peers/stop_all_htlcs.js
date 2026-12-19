const asyncAuto = require('async/auto');
const asyncUntil = require('async/until');
const {getChannels} = require('ln-service');
const {returnResult} = require('asyncjs-util');
const {subscribeToForwardRequests} = require('ln-service');

const flatten = arr => [].concat(...arr);
const {isArray} = Array;
const isSameKey = (a, b) => !!a && a.toLowerCase() === b.toLowerCase();
const stopHtlcsIntervalMs = 3000;

/** Stop all HTLCs with a peer until a channel disappears

  {
    id: <Standard Format Channel Id To Close String>
    ids: [<Standard Format Channel Id With Peer String>]
    lnd: <Authenticated LND API Object>
    peer: <Peer Public Key Hex Encoded String>
  }

  @returns via cbk or Promise
*/
module.exports = ({id, ids, lnd, peer}, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!id) {
          return cbk([400, 'ExpectedChannelIdToStopHtlcsFor']);
        }

        if (!isArray(ids)) {
          return cbk([400, 'ExpectedArrayOfChannelIdsToStopAllHtlcs']);
        }

        if (!lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndToStopAllHtlcs']);
        }

        if (!peer) {
          return cbk([400, 'ExpectedPeerToStopAllHtlcsWith']);
        }

        return cbk();
      },

      // Stop HTLCs
      stop: ['validate', ({}, cbk) => {
        const block = [];
        const held = [];
        const state = {has_channel: true};
        const sub = subscribeToForwardRequests({lnd});
        const writing = new Set();

        ids.forEach(id => block.push(id));

        // HTLCs are not being stopped when a forward cannot be resolved
        const failed = err => {
          const error = [503, 'FailedToResolveForwardStoppingHtlcs', {err}];

          state.err = state.err || error;

          // The forward is still held on the stream, so close the stream
          return sub.cancel();
        };

        // Keep track of a resolution until it is written, a write can fail
        const written = resolution => {
          const write = resolution.catch(failed);

          writing.add(write);

          return write.then(() => writing.delete(write));
        };

        const resolveForward = request => {
          // Do not allow forwards inbound from the peer
          if (block.includes(request.in_channel)) {
            return written(request.reject({}));
          }

          // Do not allow forwards outbound to the peer
          if (block.includes(request.out_channel)) {
            return written(request.reject({}));
          }

          // Do not allow forwards that ask for the peer and not a channel
          if (isSameKey(request.out_public_key, peer)) {
            return written(request.reject({}));
          }

          // Don't touch forwards on other peers
          return written(request.accept({}));
        };

        // HTLCs are not being stopped when the interception fails
        sub.on('error', err => {
          const error = [503, 'UnexpectedErrorStoppingAllHtlcs', {err}];

          return state.err = state.err || error;
        });

        sub.on('forward_request', request => {
          // A forward can ask for an alias, so wait for the peer channel ids
          if (!state.is_listed) {
            return held.push(request);
          }

          return resolveForward(request);
        });

        return asyncUntil(
          cbk => cbk(state.err, !state.has_channel),
          cbk => {
            return getChannels({lnd, partner_public_key: peer}, (err, res) => {
              if (!!err) {
                return cbk(err);
              }

              // Forwards can ask for a channel by an alias or other id
              const peerIds = flatten(res.channels.map(channel => {
                return [channel.id].concat(channel.other_ids);
              }));

              // Add new channel ids to the block list
              peerIds.filter(n => !block.includes(n)).forEach(n => {
                return block.push(n);
              });

              // Forwards that waited for the peer channel ids are resolved
              state.is_listed = true;

              held.splice(Number()).forEach(resolveForward);

              // The channel can be listed under an alias or another id
              state.has_channel = peerIds.includes(id);

              // Exit early when the channel is still there
              if (!!state.has_channel) {
                return setTimeout(cbk, stopHtlcsIntervalMs);
              }

              return cbk();
            });
          },
          err => {
            // Forwards still waiting are resolved with the ids that are known
            held.splice(Number()).forEach(resolveForward);

            // Stop blocking forwards
            sub.removeAllListeners();

            // Wait for resolutions that are still being written to finish
            return Promise.all(Array.from(writing)).then(() => {
              return cbk(err || state.err);
            });
          }
        );
      }],
    },
    returnResult({reject, resolve}, cbk));
  });
};
