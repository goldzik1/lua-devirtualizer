'use strict';
// Hosts whose numbers have an integer and a float subtype (Lua 5.3+, FiveM): 1 and 1.0 are different constants, natives of the game take floats, and
// integers have 64 bits. Scripts are protected by test/vmgen, recovered, and both versions run in the runtime of the same host.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generate } = require('./vmgen');
const { deobfuscate } = require('../lib/pipeline');
const RT = require('../lib/rt/runtime');
const { Suite } = require('./harness');

// see evaluator.test.js
const FEATURES = { stage: false, instructions: 'arrays', reader: 'plain' };
const SOURCE = `
local function show(...)
  local t = table.pack(...)
  for i = 1, t.n do t[i] = tostring(t[i]) .. ":" .. tostring(math.type(t[i])) end
  print(table.concat(t, " "))
end
show(1, 1.0, -1.0, 0.0, 255, 0.5, 1e15, 2 ^ 53)
show(10 / 2, 7 // 2, 7.0 // 2, 7 % 2.0, 3 | 4, 1 << 40, ~0, 5 ~ 3)
show(9007199254740993, math.maxinteger, 0x7fffffffffffffff, math.mininteger)
show(math.mininteger + 1, math.mininteger + 512, math.maxinteger - 1, -9007199254740993, -2.0 ^ 63)
for i = math.maxinteger - 3, math.maxinteger - 2 do show(i) end
for i = math.mininteger + 3, math.mininteger + 2, -1 do show(i) end
local alpha, step, big = 200.0, 0.25, 9007199254740993
for i = 1, 3 do alpha = alpha - step * i big = big + i end
show(alpha, big, big & 0xff)
local t = { [1.0] = "one", [2] = "two" }
show(t[1], t[2.0], #t, 1 == 1.0, 3 == 3.5)
for x = 1.0, 2.0, 0.5 do show(x) end
if alpha == 198.5 then show(alpha + 1.5) else show(alpha) end
SetTextScale(0.0, 1.0, 1)`;

function run(source, host) {
  const rt = new RT.Runtime(host), out = [];
  rt.output = text => out.push(text);
  rt.define('SetTextScale', (...a) => { out.push(a.map(v => rt.R.tostr(v)).join(' ') + '\n'); return []; });
  try {
    rt.limit({ steps: 1e6 });
    rt.load(source, '=script')();
  } catch (e) {
    if (!(e instanceof RT.LuaError)) throw e;
    out.push('error: ' + rt.R.tostr(e.value));
  } finally {
    rt.limit();
  }
  return out.join('');
}

// A number that a 64 bit integer cannot hold is an error where the language has integers. Elsewhere C converts it, on x86-64 to the lowest one.
const LOW = '-9223372036854775808', CAST = ['roblox', 'lua51', 'luajit'], CHECKED = ['lua53', 'lua54', 'fivem'];
const refused = 'false\tnumber has no integer representation';
const TOO_LARGE = [
  [CAST, 'print(("%d %i %d %5.2d"):format(1/0, -1/0, 1e300, 0/0))', `${LOW} ${LOW} ${LOW} ${LOW}`],
  [CAST, 'print(("%x %x %X %u"):format(1/0, 2^63 + 2048, -1, 2^64 - 2048))', '8000000000000000 8000000000000800 FFFFFFFFFFFFFFFF 18446744073709549568'],
  [[...CAST, ...CHECKED], 'print(("%d %d %d %.0d|"):format(2^60, -2^53, 7, 0))', '1152921504606846976 -9007199254740992 7 |'],
  [CHECKED, `for _, x in ipairs({ 1/0, 0/0, 2.0^63, 1e300, 1.5 }) do
    local ok, message = pcall(string.format, "%d", x)
    print(ok, message:match("number has no integer representation"))
  end`, Array(5).fill(refused).join('\n')],
  [CHECKED, 'print(("%d"):format("9223372036854775807"), pcall(string.sub, "abc", 1, "9223372036854775807"))', '9223372036854775807\ttrue\tabc'],
  [['lua54'], 'print(math.ult(1, -1), pcall(math.ult, 1, 1e300))', "true\tfalse\tbad argument #2 to 'ult' (number has no integer representation)"],
  [['roblox'], 'print(string.pack("<i8", 1/0):byte(1, -1))', '0\t0\t0\t0\t0\t0\t0\t128'],
  [['luajit'], 'print(1LL + 1/0, 1LL < 1/0, bit.band(1LL, 1/0), 3LL ^ 1000000007, 2LL ^ 63, (-1LL) ^ -3)',
    `${LOW.replace(/8$/, '7')}LL\tfalse\t0LL\t-8756472485195423605LL\t${LOW}LL\t-1LL`],
  [[...CAST, ...CHECKED], 'math.randomseed(1/0) print(math.random(1, 1), pcall(string.rep, "", 0))', '1\ttrue\t'],
  [CAST, 'print(("abc"):sub(1, 1/0) == "", ("ab"):rep(1/0) == "", (pcall(select, 1/0, 5)), pcall(unpack, {}, 1/0, 1/0))', 'true\ttrue\tfalse\ttrue\tnil'],
  [CHECKED, 'print(pcall(string.sub, "abc", 1, 1/0))', "false\tbad argument #3 to 'sub' (number has no integer representation)"],
  [CHECKED, 'print(pcall(table.unpack, nil))', 'false\tattempt to get length of a nil value'],
  // a position with a fraction
  [CAST, 'print(("abc"):byte(1.5, 3)) print(("abcdef"):sub(1.5, 3.9), ("abc"):byte(2.7), ("abc"):byte(-1.5, -1), ("abc"):byte(-0.5))', '97\t98\t99\nabc\t98\t99'],
  [CHECKED, 'print(pcall(string.byte, "abc", 1.5, 3)) print(pcall(string.byte, "abc", 1.5)) print((pcall(string.sub, "abc", 1.5)))',
    `${"false\tbad argument #2 to 'byte' (number has no integer representation)\n".repeat(2)}false`],
  // positions behind 2^53, where i + 1 can be i
  [CAST, 'print((pcall(unpack, {}, 2^53, 2^53 + 2)))', 'true'],
  [CHECKED, 'print(select("#", table.unpack({}, 2^53, 2^53 + 2)), table.concat({ [2^53] = "x" }, "", 2^53, 2^53))', '3\tx'],
  [CAST, 'print(select("#", table.remove({})), select("#", table.remove({}, 1)), select("#", table.remove({ 5 })))', '0\t0\t1'],
  [CHECKED, 'print(select("#", table.remove({})), select("#", table.remove({}, 1)), select("#", table.remove({ 5 })))', '1\t1\t1'],
  // Lua 5.3 converts the texts in a loop, to floats if the first value or the step is one
  [['lua53'], 'for i = 1, "9223372036854775807" do print(i) if i == 2 then break end end for i = "9223372036854775807", 1 do end for i = "1", 2 do print(i) end',
    '1\n2\n1.0\n2.0'],
];

const suite = new Suite('numbers');
for (const [hosts, source, wanted] of TOO_LARGE) for (const host of hosts) {
  suite.test(`${host}: ${source}`, () => {
    const got = run(source, host).trimEnd();
    if (got !== wanted.trimEnd()) throw new Error(`expected ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}`);
  });
}
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-numbers-'));
try {
  for (const host of ['fivem', 'lua54']) for (const seed of [1, 2, 3]) {
    const label = `${host}, seed ${seed}`, file = path.join(folder, 'script.lua'), expected = run(SOURCE, host);
    fs.writeFileSync(file, generate(SOURCE, { style: 'v14', host, seed, features: FEATURES }), 'latin1');
    const { source, report } = deobfuscate(file);
    suite.check(`${label}: complete`, !report.incomplete, JSON.stringify(report.failures.slice(0, 3)));
    const result = run(source, host);
    suite.check(`${label}: same output`, result === expected, `expected\n${expected}\ngot\n${result}\nfrom\n${source}`);
    suite.check(`${label}: floats stay floats`, /SetTextScale\(0\.0, 1\.0, 1\)/.test(source), source.slice(-200));
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}
suite.finish();
