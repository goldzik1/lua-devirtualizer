'use strict';
/*
 * node dev/functions.js <original> <output> [options]   calls every function of both scripts with made-up arguments, see lib/verify/functions.js
 *   --host NAME    roblox (default), fivem, luajit, lua51, lua53, lua54     --world n    another variant of the guessed answers (default 0)
 *   --steps n      budget of one call in the original (default 1e6)         --seconds n  time for all calls of one script (default 100)
 *   --show n       lines with a difference to describe (default 10)         --no-sandbox see lib/verify/run.js
 * Exit code: 0 = every function of the output does what one of the original does, 1 = some do not, 2 = could not run.
 */
const fs = require('fs');
const { compareFunctions, report } = require('../lib/verify/functions');

const VALUES = ['host', 'world', 'show', 'steps', 'seconds'];
const argv = process.argv.slice(2);
const flag = name => argv.includes('--' + name);
const option = (name, fallback) => (flag(name) ? argv[argv.indexOf('--' + name) + 1] : fallback);
const files = argv.filter((a, i) => !a.startsWith('--') && !VALUES.some(name => argv[i - 1] === '--' + name));

async function main() {
  if (files.length !== 2) throw new Error('two files are needed: <original> <output>');
  const [original, output] = files.map(file => fs.readFileSync(file, 'latin1')); // Lua strings are bytes
  const options = { host: option('host', 'roblox'), world: Number(option('world', 0)), sandbox: !flag('no-sandbox') };
  if (flag('steps')) options.callSteps = Number(option('steps'));
  if (flag('seconds')) {
    options.budget = Number(option('seconds'));
    options.seconds = 2 * options.budget + 60; // of the process, which runs the script itself as well
  }
  const r = await compareFunctions(original, output, options);
  console.log(report(r, { limit: Number(option('show', 10)) }));
  return !r.ran ? 2 : r.same ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, e => {
  console.error(e.message);
  process.exitCode = 2;
});
