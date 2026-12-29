'use strict';
// Scripts with two stages: the first function of the VM is a prologue that decodes the real script with a key taken from its host.
// And scripts whose loader needs the key before there is any function of the VM.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread } = require('worker_threads');
const { Suite } = require('./harness');
const { deobfuscate } = require('../lib/pipeline');
const { load } = require('../lib/vm/load');
const { whyItEnded, conversation } = require('../lib/vm/bootstrap');
const { twoStages } = require('./two-stages');

// days since 1970 of the day for which this key is right: 2025-01-08 (the mock host's clock starts at 2025-01-01)
const ASK_DATE = 'math.floor(os.time() / 86400) - 20089';

function tests() {
  const suite = new Suite('bootstrap');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-bootstrap-'));
  try {
    const file = path.join(folder, 'two-stages.lua');
    // r1 = print; r2 = "it works"; r1(r2)
    const script = [[[6, 1, 1, 0], [4, 2, 2, 0], [3, 1, 2, 0], [7, 0, 0, 0]], ['print', 'it works']];
    for (const [what, prologue] of [['the script behind the prologue', true], ['a loader that asks the engine', false]]) {
      fs.writeFileSync(file, twoStages(...script, { prologue }));
      const { source } = deobfuscate(file);
      suite.check(what, source.trim() === 'print("it works")', source);
    }

    for (const [what, options, wanted] of [['no', {}, false], ['in the prologue', { setup: 'cache = {}' }, true], ['in a loader', { setup: 'cache = {}', prologue: false }, true]]) {
      fs.writeFileSync(file, twoStages(...script, options));
      suite.check(`globals that were set: ${what}`, load(file).touched === wanted);
    }
    // Functions of the VM that check the host while the script is loaded. When one does not accept it, it calls a function that never returns.
    const crash = 'T.make(T, { 8 }, {}, {}, {}, {})', check = then => `if Instance.new("Frame").ClassName ~= "TextBox" then ${then} end `;
    for (const [what, setup] of [['a check that ends in a loop', check(`${crash}()`)],
      ['two of them', `${check(`${crash}()`)} local function call(f) f() end ${check(`call(${crash})`)}`]]) {
      fs.writeFileSync(file, twoStages(...script, { prologue: false, setup }));
      const started = Date.now(), { source, report } = deobfuscate(file), ms = Date.now() - started;
      suite.check(`a loader with ${what}`, source.trim() === 'print("it works")' && !report.incomplete, source);
      suite.check(`a loader with ${what}: time`, ms < 20000, `${ms} ms`);
    }
    // several functions of the interpreter share this variable, and all of them get to the script
    fs.writeFileSync(file, twoStages(...script, { locals: 'local apply; apply = function(f, x) return f(x) end', call: 'apply(R[A[pc]], R[B[pc]])' }));
    const shared = deobfuscate(file).source;
    suite.check('handed over: a function in a variable that several functions share', shared.trim() === 'print("it works")', shared);

    // objects and constants of the engine that only exist in the host the prologue ran in
    const setup = 'T.place, T.letter, T.kinds, T.offset = game, Enum.KeyCode.E, Enum.Material, Vector2.new(3, 4.5)';
    const read = (name, field) => { // r1 = T; r2 = r1[name]; r2 = r2[field]; r1 = print; r1(r2)
      const code = [[1, 1, 0, 0], [2, 2, 1, 2], ...(field ? [[2, 2, 2, 3]] : []), [6, 1, 1, 0], [3, 1, 2, 0], [7, 0, 0, 0]];
      fs.writeFileSync(file, twoStages(code, ['print', name, field || ''], { setup }));
      return deobfuscate(file).source.trim();
    };
    const values = [['place', 'PlaceId', 'print(game.PlaceId)'], ['letter', null, 'print(Enum.KeyCode.E)'], ['kinds', 'Wood', 'print(Enum.Material.Wood)'],
      ['offset', null, 'print(Vector2.new(3, 4.5))']];
    for (const [name, field, wanted] of values) {
      const text = read(name, field);
      suite.check(`handed over: ${wanted}`, text === wanted, text);
    }

    // a key made from the date: the script only works on the day it was made for
    const dated = path.join(folder, 'dated.lua');
    fs.writeFileSync(dated, twoStages(...script, { key: ASK_DATE }));
    const today = deobfuscate(dated);
    const told = today.report.failures.map(f => f.msg).join(' ');
    suite.check('a key from another day: the output says so', today.report.incomplete === 1 && /damaged code.*it read the date \(2025-01-01\)/.test(told), told);
    suite.check('a key from another day: the header says so', /^-- Only the protection code[^\n]*\n-- the prologue stopped/.test(today.source), today.source.slice(0, 300));
    suite.check('a key from another day: no protection code in the output', today.source.trim().split('\n').every(line => line.startsWith('--')), today.source);
    const kept = deobfuscate(dated, { keepProtection: true });
    suite.check('a key from another day, --keep-protection: the prologue is shown', /os\.time/.test(kept.source) && kept.report.incomplete >= 1, kept.source.slice(0, 300));
    // the same script made for the day of the mock host: what stops it above is the day and nothing else
    fs.writeFileSync(dated, twoStages(...script, { key: 'math.floor(os.time() / 86400) - 20082' }));
    const fits = deobfuscate(dated);
    suite.check('a key from the day of the mock host', fits.source.trim() === 'print("it works")' && !fits.report.incomplete, fits.source);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }

  // what a key may have been made of: the answer of a key system, asked through the request function of an executor
  const event = (kind, name, ...args) => ({ kind, name, args, where: '' });
  const host = { stopped: undefined, dateReads: 0, events: [
    event('read', 'game:GetService', '"HttpService"'), event('call', 'request', '{Method = "POST", Url = "https://keys.example/check"}'),
    event('warn', '', 'Key verification unavailable'), event('error', '', '[string "Luraph"]:1: attempt to get length of a number value')] };
  const why = whyItEnded(host, 'the prologue');
  suite.check('a key from a request of an executor', /^the prologue stopped with .*length of a number value; its key may depend on what request\(\{Method = "POST", Url = "https:\/\/keys\.example\/check"\}\) answers/.test(why), why);
  const address = `https://keys.example/${'0123456789abcdef'.repeat(15)}`;
  host.events[1] = event('call', 'request', `{Url = "${address}"}`);
  const told = conversation(host);
  suite.check('the requests and messages of a prologue are told in full', told.length === 2 && told[0] === `request({Url = "${address}"})`
    && told[1] === 'warn: Key verification unavailable', told.join('\n'));
  host.events[1] = event('read', 'HttpService.HttpEnabled');
  suite.check('no request, no guess', !/its key may depend/.test(whyItEnded(host, 'the prologue')), whyItEnded(host, 'the prologue'));

  suite.finish();
}

// the prologue of real scripts tests how deep calls can be nested, which takes a large stack
if (isMainThread) {
  const worker = new Worker(__filename, { resourceLimits: { stackSizeMb: 256 } });
  worker.on('error', error => { console.error(error); process.exitCode = 1; });
  worker.on('exit', code => { process.exitCode = process.exitCode || code; });
} else {
  tests();
}
