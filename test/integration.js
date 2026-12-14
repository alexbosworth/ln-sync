const {join} = require('node:path');
const {readdirSync} = require('node:fs');
const {run} = require('node:test');
const {spec} = require('node:test/reporters');

const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {cleanUpLightningClusters} = require('ln-docker-daemons');
const {prepareLightningClusters} = require('ln-docker-daemons');

const concurrency = 3;
const failureExitCode = 1;
const {keys} = Object;
const signalExitCodes = {SIGINT: 130, SIGTERM: 143};
const timeout = 1000 * 60 * 5;

const dirs = ['integration'];

// Cluster shapes that many test files spawn are restored from a template,
// a test file with a shape of its own makes its cluster from scratch
const specs = [{}, {size: 2}];

const asPath = file => join(file.path || file.parentPath, file.name);
const flatten = arr => [].concat(...arr);

const files = flatten(dirs.map(dir => {
  return readdirSync(join(__dirname, dir), {withFileTypes: true}).map(asPath);
}));

const started = {abort: new AbortController()};

// Remove the templates and Docker objects of the run when it is interrupted
keys(signalExitCodes).forEach(signal => {
  return process.once(signal, () => {
    const exit = () => cleanUpLightningClusters({}, () => {
      return process.exit(signalExitCodes[signal]);
    });

    started.is_interrupted = true;

    // Exit early when no test files were started
    if (!started.tests) {
      return exit();
    }

    // The test files stop, and their processes are all gone at beforeExit
    process.once('beforeExit', exit);

    return started.abort.abort();
  });
});

asyncAuto({
  // Prepare the cluster templates before any test file spawns a cluster
  prepare: cbk => {
    // Template wallets unlock quickly, with an LND image that is built once
    return prepareLightningClusters({specs, is_lowscrypt: true}, cbk);
  },

  // Start the test files
  tests: ['prepare', asyncify(({}) => {
    const {signal} = started.abort;

    started.tests = run({concurrency, files, signal, timeout});

    return started.tests;
  })],

  // Wait for the test files to finish
  finish: ['tests', ({tests}, cbk) => {
    // The run reports a failure by its exit status, so CI fails along with it
    tests.on('test:fail', () => process.exitCode = failureExitCode);

    tests.compose(spec).pipe(process.stdout);

    return tests.once('end', () => {
      // Exit early when interrupted, the interruption cleans up afterwards
      if (!!started.is_interrupted) {
        return;
      }

      return cbk();
    });
  }],

  // Remove the templates and Docker objects of the run
  cleanUp: ['finish', ({}, cbk) => cleanUpLightningClusters({}, cbk)],
},
err => {
  // Exit early when the run went through
  if (!err) {
    return;
  }

  // Fail the run with the error, after removing anything that was made
  return cleanUpLightningClusters({}, () => {
    console.error(err);

    return process.exitCode = failureExitCode;
  });
});
