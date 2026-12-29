'use strict';
// Odd arguments in the runtime (lib/rt): a program gets the answer or the error of its host, never an exception of JavaScript, which no pcall catches.
const { Runtime } = require('../lib/rt/runtime');
const { Suite } = require('./harness');

const suite = new Suite('runtime');
function expect(label, hosts, source, wanted) {
  for (const host of hosts) suite.test(`${label} (${host})`, () => {
    const runtime = new Runtime(host), got = runtime.load(source)().map(v => runtime.R.tostr(v)).join(' ');
    suite.check(label, got === wanted, `expected ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}`);
  });
}

// This one comes first: later on V8 has compiled the regular expressions that it has no room for when the stack is full
expect('endless recursion through protected calls', ['luajit', 'lua54', 'roblox'], `
  local function f(s) local works, text = pcall(f, s .. "a") return works, tostring(text) end
  local function g() return xpcall(g, function(text) return text end) end
  f("")
  g()
  return "still here"`, 'still here');
// the position of an error is looked for on the stack, also when there is hardly any room left
expect('errors of the library when the stack is almost full', ['luajit', 'lua54', 'roblox'], `
  local n = 0
  local function f(s)
    n = n + 1
    if n < 60000 then pcall(f, "a") end
    pcall(string.lower)
    return s:rep(1)
  end
  for i = 1, 5 do n = 0 pcall(f, "a") end
  return "still here", (select(2, pcall(string.lower)):match("argument"))`, 'still here argument');

// what a double becomes next to an integer of LuaJIT's FFI
expect('NaN and infinity as 64 bit integers', ['luajit'], 'return bit.band(7LL, 0 / 0), bit.bor(0LL, 1 / 0), bit.bxor(1ULL, -1 / 0), 1LL + 0 / 0',
  '0LL -9223372036854775808LL 9223372036854775809ULL -9223372036854775807LL');
expect('comparison of 64 bit integers', ['luajit'], 'return 1LL > -1 / 0, 1LL < 0 / 0, 1LL <= 1.5, 1LL == 1.5, -1LL == 0xffffffffffffffffULL, -1LL < 1ULL, 1LL == nil',
  'true false true true true false false');
expect('powers of 64 bit integers', ['luajit'], 'return 2LL ^ 1000000000, 3ULL ^ 41, (-1LL) ^ -3LL, 2LL ^ -1, 0LL ^ -1, 5LL ^ 0',
  '0LL 18026252303461234787ULL -1LL 0LL 9223372036854775807LL 1LL');
expect('an unsigned operand makes the other one unsigned', ['luajit'], 'return 10ULL % -3, 10LL % -3, 10ULL / -3, 7LL / 0', '10ULL 1LL 0ULL -9223372036854775808LL');
expect('64 bit operations check their arguments', ['luajit'], 'return pcall(bit.band, 1LL, {})', 'false bad argument #2 to \'band\' (number expected, got table)');

expect('the iterator of utf8.codes', ['lua54', 'fivem', 'roblox'], `
  local step = utf8.codes("ab")
  local place, code = step("ab", "1")
  local first, digit = step(5)
  local r = { place, code, first, digit, (select("#", step("ab", 9))), (select(2, step("ab", -4))) }
  for i = 1, #r do r[i] = ("%d"):format(r[i]) end
  return table.concat(r, " "), (pcall(step, {})), (pcall(step))`, '2 98 1 53 0 97 false false');

expect('names of files', ['luajit', 'lua51', 'lua54'], `
  local r = {}
  for _, f in ipairs { io.open, io.lines, os.remove, os.rename, os.getenv, require } do r[#r + 1] = select(2, pcall(f, {})) end
  r[#r + 1] = select(2, pcall(os.rename, "a"))
  return table.concat(r, "\\n"), io.open(5)`,
`bad argument #1 to 'open' (string expected, got table)
bad argument #1 to 'lines' (string expected, got table)
bad argument #1 to 'remove' (string expected, got table)
bad argument #1 to 'rename' (string expected, got table)
bad argument #1 to 'getenv' (string expected, got table)
bad argument #1 to 'require' (string expected, got table)
bad argument #2 to 'rename' (string expected, got no value) nil 5: No such file or directory 2`);

expect('a string that is too long', ['luajit', 'lua54', 'roblox'], `
  local s = ("x"):rep(2 ^ 28)
  local function double() return s .. s end
  local thread = coroutine.create(double)
  local r = { pcall(double) }
  r[3], r[4] = coroutine.resume(thread)
  r[5], r[6] = xpcall(double, function(text) return "handled: " .. text end)
  for i = 1, 6 do r[i] = tostring(r[i]) end
  return table.concat(r, " "), coroutine.status(thread)`, 'false not enough memory false not enough memory false handled: not enough memory dead');
expect('endless recursion in a coroutine', ['luajit', 'lua54', 'roblox'], `
  local function deep() return 1 + deep() end
  local works, text = coroutine.resume(coroutine.create(deep))
  return works, text:match("stack overflow$")`, 'false stack overflow');
suite.finish();
