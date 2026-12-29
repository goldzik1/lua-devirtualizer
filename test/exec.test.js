'use strict';
// Details of the verification hosts' executor (lib/verify/exec.js, codegen.js, std/*) in which it once differed from Luau.
const { Suite, runSource } = require('./harness');
const { Host } = require('../lib/verify/host');
const { Restart, LuaTable, LuaError } = require('../lib/verify/exec');
const { createHost } = require('../lib/verify/hosts');

/** Everything a script prints, and the error it ends with. `plain`: on ordinary JS functions instead of generators, where possible. */
function run(source, plain = false, dialect = 'luau') {
  const host = new Host({ steps: 1e6, plain });
  host.dialect = dialect;
  host.run(host.compile(source, 'Script'));
  return host.events.map(e => (e.kind === 'print' ? e.args[0] : `${e.kind}: ${e.args[0]}`)).join('\n');
}

const suite = new Suite('exec');
const expect = (label, source, wanted, dialect) => suite.test(label, () => {
  for (const plain of [false, true]) {
    const got = run(source, plain, dialect);
    suite.check(label, got === wanted, `expected ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}${plain ? ' without generators' : ''}`);
  }
});
/** The same for the mock host and for the runtime that executes loaders, lib/rt. */
const expectBoth = (label, source, wanted) => suite.test(label, () => {
  for (const [runtime, got] of [['lib/verify', run(source)], ['lib/rt', runSource(source).out]]) suite.check(`${label}, ${runtime}`, got === wanted, got);
});

suite.test('guessed comparisons agree with each other in every world', () => {
  for (let world = 0; world < 4; world++) {
    const host = createHost('luajit', { world });
    host.run(host.compile(`for i = 1, 20 do
      local a, b = Thing["n" .. i], i % 2 == 0 and 5 or Other["n" .. i]
      if (a < b) == (a >= b) or (a < b) ~= (b > a) or (a == b) ~= (b == a) or (a == b) == (a ~= b) then print("contradiction", i) end
      if (a == 5) ~= (5 == a) or (a == "x") == (a ~= "x") then print("constant", i) end
    end`, 'Script'));
    const events = host.events.filter(e => e.kind !== 'read');
    suite.check(`world ${world}`, events.length === 0, events.slice(0, 3).map(e => e.args[0]).join(', '));
  }
});
expect('the bounds of a loop are all evaluated before one of them is refused', `
  local function limit() print("limit") return 2 end
  local function step() print("step") return "no" end
  print(pcall(function() for i = "x", limit() do end end))
  print(pcall(function() for i = 1, limit(), step() do end end))
  for i = "1", limit(), "1" do print(i) end`,
"limit\nfalse Script:4: invalid 'for' initial value (number expected, got string)\n"
  + "limit\nstep\nfalse Script:5: invalid 'for' step (number expected, got string)\nlimit\n1\n2");
suite.test('functions of the engine with numbers that no integer can hold', () => {
  const host = createHost('roblox', { steps: 1e6 });
  host.run(host.compile(`
    local r = Random.new(5)
    print(r:NextInteger(1, 10), r:NextInteger(1, math.huge) <= 1, pcall(r.NextInteger, r) == false)
    print(Random.new(1/0):NextInteger(1, 10), Random.new(0/0):NextInteger(1, 10))
    print(string.format("%d %d %x %x", 2^63, -2^70, 2^63 + 2048, 1/0), string.pack("<i8", 1/0):byte(-2, -1))
    print((pcall(newcclosure, nil)), (pcall(setrawmetatable, {}, 5)))
    local path = Instance.new("Path2D")
    path.Parent = Instance.new("Frame")
    print(path:GetPositionOnCurve(0.5), path:GetTangentOnCurve(0/0))`, 'Script'));
  const got = host.events.filter(e => e.kind === 'print' || e.kind === 'error').map(e => e.args[0]).join('\n');
  // the numbers of Random are those the evaluator computes, see lib/vm/engine.js
  const wanted = `7 true true
8 3
-9223372036854775808 -9223372036854775808 8000000000000800 8000000000000000 0 128
false false
{0, 0}, {0, 0} 0, 0`;
  suite.check('output', got === wanted, `expected ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}`);
});
expect('1 to any power, as in C', 'print(1^(1/0), 1^(0/0), (-1)^(-1/0), math.pow(1, 1/0), (0/0)^0, (-8)^(1/3) ~= (-8)^(1/3))', '1 1 1 1 1 true');
expect('next after the last key was removed', `
  local t = { a = 1 }
  for k in next, t do t[k] = nil end
  print(next(t))`, 'nil');
expect('next with a key that never existed', 'print(pcall(next, {}, "x"))', "false invalid key to 'next'");
expect('a missing method is noticed behind the arguments', `
  local t = {}
  print(pcall(function() t:method(print("argument")) end))`,
"argument\nfalse Script:3: attempt to call missing method 'method' of table");
expect('the condition of a loop with labels sees the locals of its body', `
  local n = 0
  repeat
    local done
    ::again::
    n = n + 1
    if n < 3 then goto again end
    done = n > 4
  until done
  print(n)`, '5', 'luajit');
expect('getfenv inside of a __call metamethod', `
  local t = setmetatable({}, { __call = function(self, x) return getfenv(1) == getfenv(0), x end })
  print(t(5))`, 'true 5');
expect('tables look the same however they were filled', `
  local a, b = { nil, nil, 3 }, {}
  b[3] = 3
  print(#a == 3, #b == 0)
  error(a)`, 'true true\nerror: {[3] = 3}');
expect('until sees the locals of a body with labels', `
  local n = 0
  repeat
    n = n + 1
    local x = n * 2
    if n % 2 == 1 then goto skip end
    print(x)
    ::skip::
  until x >= 8`, '4\n8');
expect('threads, errors and iterators', `
  local function add(a, b) return a + b end
  local function total(t) local n = 0 for _, v in ipairs(t) do n = add(n, v) end return n end
  local function each(t) local i = 0 return function() i = add(i, 1) return t[i] end end
  local function fail(x) error("bad " .. tostring(x)) end
  local function where(...) fail(...) end
  local function many(a, b, c, d, e, f, g) return select("#", a, b, c, d, e, f, g), g end
  local step = coroutine.wrap(function() for i = 1, 3 do coroutine.yield(total({ i, i })) end end)
  print(step(), step(), step())
  print(pcall(where, 1))
  print(xpcall(where, function(message) return "handler: " .. message end, 2))
  for v in each({ 5, 6 }) do print(v, many(1, 2, 3, 4), many(1, 2, 3, 4, 5, 6, v)) end
  print(coroutine.isyieldable(), pcall(coroutine.isyieldable))
  print(pcall(table.sort, { 3, 2, 1 }, function() coroutine.yield() end))`,
`2 4 6
false Script:5: bad 1
false handler: Script:5: bad 2
5 7 7 5
6 7 7 6
true true true
false attempt to yield across metamethod/C-call boundary`);
suite.test('a script that waits although nobody expected it', () => {
  let error = null;
  try { run('local function pause() coroutine.yield() end pause() print("behind")', true); } catch (e) { error = e; }
  suite.check('has to start again', error instanceof Restart, String(error));
});

suite.test('an array cannot get longer than Luau allows, before the memory of the process runs out', () => {
  const t = new LuaTable();
  t.a.length = LuaTable.MOST + 1; // as if a loop had filled it up to there
  let error = null;
  try { t.set(LuaTable.MOST + 1, true); } catch (e) { error = e; }
  suite.check('table overflow', error instanceof LuaError && error.value === 'table overflow', String(error));
});

expect('wrong arguments of the iterator ipairs returns', `
  local step, t = ipairs({ 5 })
  print(step(t, 0)) print(select("#", step(t, 1)))
  for _, arguments in { {}, { t }, { 5, 0 } } do print((select(2, pcall(step, table.unpack(arguments))):match("%((.*)%)"))) end`,
`1 5
0
number expected
number expected
table expected, got number`);
expect('texts that are too long', `
  local s = ("x"):rep(2 ^ 28)
  print(pcall(function() return s .. s end))
  print(pcall(string.pack, "c999999999", "x"))`, 'false not enough memory\nfalse not enough memory');
suite.test('wrong arguments of math.ult', () => {
  const host = createHost('lua54');
  host.run(host.compile('print(math.ult(1, -1), math.ult("2", 1)) for _, v in ipairs({ 0.5, 1 / 0, "x" }) do print(pcall(math.ult, 1, v)) end'));
  const got = host.events.map(e => e.args[0]).join('\n');
  suite.check('results and errors', got === `true false
false invalid argument #2 to 'ult' (number has no integer representation)
false invalid argument #2 to 'ult' (number has no integer representation)
false invalid argument #2 to 'ult' (number expected, got string)`, got);
});

suite.test('integers a double cannot hold', () => {
  const host = createHost('lua54');
  host.run(host.compile(`local a, b = 1, 0.5
  print(a - 0xFFFFFFFFFFFFFFFF, a + 9223372036854775807, 9223372036854775807 - a, a * -9223372036854775807, b + 9223372036854775807 > a)
  print(a < 9223372036854775807, 9223372036854775807 < a, 0xFFFFFFFFFFFFFFFF == -1, a == 0xFFFFFFFFFFFFFFFF)
  for i = 1, math.maxinteger do if i == 3 then print(i) break end end
  local big = math.maxinteger
  print(table.concat({ big, 1 }, ' '), ('a-b'):gsub('-', big), ('a'):gsub('a', function() return big end),
    tostring(setmetatable({}, { __tostring = function() return big end })))`));
  const got = host.events.map(e => e.args[0]).join('\n');
  suite.check('as numerals, as limit of a loop, as texts', got === `2 -9223372036854775808 9223372036854775806 -9223372036854775807 true
true false true false
3
9223372036854775807 1 a9223372036854775807b 9223372036854775807 9223372036854775807`, got);
});
expect('a bracket as a plain text, bytes of zero', `
  print(("a)b"):find(")"), ("a)b"):find("b)"), pcall(string.match, "a)b", ")"))
  print(("1\\0z"):find("%z"), ("\\0\\0z1"):match("%Z+"), ("\\0z"):gsub("[%z]", "-"))`, '2 nil false invalid pattern capture\n2 z1 -z 1');
expect('a chunk whose name is empty', 'print(pcall(loadstring("\\nerror(1 .. 2)", "="))) print(pcall(loadstring("local x = nil + 1", "@")))',
  'false :2: 12\nfalse :1: attempt to perform arithmetic (add) on nil and number');
expectBoth('integers a double holds, but not all of its digits', `
  print(string.format("%d %i", 2 ^ 60, -2 ^ 60)) print(string.format("%d", 2 ^ 63)) print(string.format("%.20d|%5d|%-5d|%+d|%.0d", 2 ^ 53, 3, 3, 3, 0))
  print(string.format("%x %X", 2 ^ 63 + 2 ^ 62, -1)) print(string.format("%d", 1 / 0))`, `1152921504606846976 -1152921504606846976
-9223372036854775808
00009007199254740992|    3|3    |+3|
c000000000000000 FFFFFFFFFFFFFFFF
-9223372036854775808`);
expectBoth('typeof of a proxy whose metatable has a __type',
  'local p = newproxy(true) getmetatable(p).__type = "CFrame" print(typeof(p)) print((pcall(string.rep, p, 1)))', 'userdata\nfalse');
expectBoth('only the spaces of C are spaces', `
  for _, text in ipairs({ "\\xa015", "15\\xa0", " \\v 15\\r\\n" }) do print(tonumber(text)) print(tonumber(text, 16)) print(#text:gsub("%s", "")) end`,
  'nil\nnil\n3\nnil\nnil\n3\n15\n21\n2');

suite.test('the metamethods of an engine object can be called', () => {
  const host = createHost('roblox', { steps: 1e6 });
  host.run(host.compile('local meta = getrawmetatable(game) print(meta.__namecall(workspace), meta.__index(workspace, "Name"))'));
  const last = host.events[host.events.length - 1];
  suite.check('__namecall and __index', last.kind === 'print' && last.args.join(' ') === 'Workspace Workspace', JSON.stringify(last));
});

suite.finish();
