'use strict';
// Writes example/ again after a change of the tool, of the page or of the generator of protected scripts: node dev/example.js
// test/example.test.js uses this as well, to see whether the files in the repository are still what the tool makes of them.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { generate } = require('../test/vmgen');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'example', 'daily.lua');
const FILES = ['daily.protected.lua', 'daily.readable.lua', 'daily.readable.html'];

/** Protects the source of the example and recovers it again. All FILES are written to `directory`; the result is what the tool has printed. */
function makeExample(directory) {
  const [input, output] = FILES.map(name => path.join(directory, name));
  fs.writeFileSync(input, generate(fs.readFileSync(SOURCE, 'latin1'), { style: 'v15', seed: 5, host: 'fivem' }), 'latin1');
  const run = spawnSync(process.execPath, [path.join(ROOT, 'deob.js'), input, '--out', output, '--html'], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`deob.js ended with code ${run.status}: ${run.stdout}${run.stderr}`);
  return run.stdout;
}

if (require.main === module) process.stdout.write(makeExample(path.join(ROOT, 'example')));

module.exports = { makeExample, FILES };
