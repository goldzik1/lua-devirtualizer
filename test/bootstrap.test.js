'use strict';
// Scripts with two stages: the first function of the VM is a prologue that decodes the real script with a key taken from its host.
// And scripts whose loader needs the key before there is any function of the VM.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread } = require('worker_threads');
const { Suite } = require('./harness');
const { deobfuscate } = require('../lib/pipeline');
const { whyItEnded, conversation } = require('../lib/vm/bootstrap');

const KEY = 7; // length of the class name "Players"
const ASK_ENGINE = '#game:GetService("Players").ClassName';
// days since 1970 of the day for which this key is right: 2025-01-08 (the mock host's clock starts at 2025-01-01)
const ASK_DATE = 'math.floor(os.time() / 86400) - 20089';

/**
 * A tiny VM. Its first program calls decode(), which subtracts a key from the numbers of the second one, and starts what it gets. Like a
 * real deserializer, decode() fails when the key was wrong. `key` is the expression the key is computed with.
 * Without prologue the loader itself decodes the script, and no instruction gets hold of the VM's own functions.
 * `setup`: statements that decode() runs first.
 */
function twoStages(script, strings, { prologue: hasPrologue = true, setup = '', key = hasPrologue ? ASK_ENGINE : '#Instance.new("TextBox").ClassName' } = {}) {
  const columns = script.map(([op, a, b, c]) => `{${[op, a, b, c].map(n => n + KEY).join(',')}}`).join(',');
  const prologue = [[1, 1], [2, 2, 1, 1], [1, 3], [3, 2, 3], [5, 2]]; // r1 = T; r2 = T.decode; r3 = T; r2 = r2(r3); return r2(...)
  const column = i => prologue.map(x => x[i] || 0).join(',');
  return `return setmetatable({
    data = "LPH!",
    names = { "decode" },
    strings = { ${strings.map(s => JSON.stringify(s)).join(',')} },
    code = { ${columns} },
    make = function(T, OPS, A, B, C, K)
      return function(...)
        local pc, R = 1, {}
        while true do
          local op = OPS[pc]
          if op < 4 then
            if op == 1 then R[A[pc]] = ${hasPrologue ? 'T' : 'nil'}
            elseif op == 2 then R[A[pc]] = R[B[pc]][K[C[pc]]]
            else R[A[pc]] = R[A[pc]](R[B[pc]]) end
          elseif op == 4 then R[A[pc]] = K[B[pc]]
          elseif op == 5 then return R[A[pc]](...)
          elseif op == 6 then R[A[pc]] = getfenv()[K[B[pc]]]
          elseif op == 8 then pc = pc - 1
          else return end
          pc = pc + 1
        end
      end
    end,
    key = function() return ${key} end,
    decode = function(T)
      ${setup}
      local key, columns = T.key(), { {}, {}, {}, {} }
      for i, row in ipairs(T.code) do for j = 1, 4 do columns[j][i] = row[j] - key end end
      if columns[1][#T.code] ~= 7 then error("damaged code") end
      return T.make(T, columns[1], columns[2], columns[3], columns[4], T.strings)
    end,
    start = function(T) ${hasPrologue ? '' : 'do return T.decode(T) end '}return T.make(T, {${column(0)}}, {${column(1)}}, {${column(2)}}, {${column(3)}}, T.names) end,
  }, {}):start()(...)`;
}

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

    // Functions of the VM that check the host while the script is loaded. When one does not accept it, it calls a function that never returns.
    const crash = 'T.make(T, { 8 }, {}, {}, {}, {})', check = then => `if Instance.new("Frame").ClassName ~= "TextBox" then ${then} end `;
    for (const [what, setup] of [['a check that ends in a loop', check(`${crash}()`)],
      ['two of them', `${check(`${crash}()`)} local function call(f) f() end ${check(`call(${crash})`)}`]]) {
      fs.writeFileSync(file, twoStages(...script, { prologue: false, setup }));
      const started = Date.now(), { source, report } = deobfuscate(file), ms = Date.now() - started;
      suite.check(`a loader with ${what}`, source.trim() === 'print("it works")' && !report.incomplete, source);
      suite.check(`a loader with ${what}: time`, ms < 20000, `${ms} ms`);
    }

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
