'use strict';
const { runCli } = require('../src/control-client.mts');

runCli(process.argv.slice(2)).then((result) => {
  if (result.out) process.stdout.write(result.out + '\n');
  if (result.err) process.stderr.write(result.err + '\n');
  process.exitCode = result.code;
});
