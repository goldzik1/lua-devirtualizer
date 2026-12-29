'use strict';
// The files in example/, which the README shows, are what the tool makes today. If this fails after a change that was meant: node dev/example.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeExample, FILES } = require('../dev/example');
const { Suite } = require('./harness');

const suite = new Suite('example'), read = file => fs.readFileSync(file, 'latin1');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-example-'));
try {
  makeExample(directory);
  for (const name of FILES) {
    const [now, before] = [directory, path.join(__dirname, '../example')].map(place => read(path.join(place, name)).split('\n'));
    const line = now.findIndex((text, i) => text !== before[i]);
    suite.check(`example/${name}`, line < 0 && now.length === before.length, `line ${line + 1} is now ${JSON.stringify(now[line])}, see dev/example.js`);
  }
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
suite.finish();
