'use strict';
// What takes long, and what happens when the time is up: no script may keep the tool busy for longer than it is allowed to.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const RT = require('../lib/rt/runtime');
const { matcher } = require('../lib/rt/pattern');
const { load } = require('../lib/vm/load');
const { World } = require('../lib/vm/pe/world');
const { TimeUp } = require('../lib/vm/pe/explore');
const { exportProgram } = require('../lib/vm/lift');
const interp = require('../lib/ir/interp');
const { decompile } = require('../lib/dec');
const { removeProtection } = require('../lib/dec/cleanup');
const { decodeStrings } = require('../lib/dec/cleanup/decoders');
const { parse } = require('../lib/lang/parser');
const { print } = require('../lib/lang/printer');
const { deobfuscate } = require('../lib/pipeline');
const { until, leaving, timeLeft, TimeLimit } = require('../lib/rt/clock');
const { Host } = require('../lib/verify/host');
const { X } = require('../lib/verify/exec');
const { search } = require('../lib/verify/std/pattern');
const { generate } = require('./vmgen');
const { random } = require('./minicompiler');
const { Suite, runSource } = require('./harness');

const suite = new Suite('limits');
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-limits-')), 'script.lua');
const equal = (what, value, wanted) => { if (value !== wanted) throw new Error(`${what}: ${value} instead of ${wanted}`); };
const write = text => { fs.writeFileSync(file, text, 'latin1'); return file; };
/** The result of `work`, which is ended with an error if it takes longer than `ms`. */
function within(ms, work) {
  let result;
  globalThis.work = () => { result = work(); };
  try { new vm.Script('work()').runInThisContext({ timeout: ms }); } finally { delete globalThis.work; }
  return result;
}

// ---- large functions -----------------------------------------------------------------------------------------------------------------------

/** How many functions the runtime translates to JavaScript while `work` runs. */
function translations(work) {
  const { Script } = vm;
  let count = 0;
  vm.Script = class extends Script { constructor(...args) { super(...args); count++; } };
  try { work(); } finally { vm.Script = Script; }
  return count;
}

// The interpreter of a loader is such a function, and the loader makes hundreds of closures of it.
suite.test('closures of a large function', () => {
  const source = `
    local list, sum = {}, 0
    for i = 1, 200 do
      local function count(n) if n > 0 then return count(n - 1) + i end ${'n = n + 1 '.repeat(7000)} return n end
      list[i] = count
    end
    for i, count in ipairs(list) do sum = sum + count(2) end
    return sum`;
  let sum;
  const count = translations(() => { [sum] = new RT.Runtime('roblox').load(source)(); });
  equal('result', sum, 200 * 7000 + 2 * (200 * 201) / 2);
  equal('translations', count, 2);
});

// ---- loops without an end --------------------------------------------------------------------------------------------------------------------

// Scripts hang on purpose where they find a host they were not made for. Nobody has to wait for the end of a loop that has nothing in it.
for (const loop of ['while true do end', 'repeat until false']) {
  suite.test(`an endless loop: ${loop}`, () => {
    const source = `print("before") pcall(function() ${loop} end) print("after")`, rt = new RT.Runtime('roblox'), out = [];
    rt.output = text => out.push(text.trim());
    rt.limit({ ms: 3000 });
    let error = null;
    try { rt.load(source)(); } catch (e) { error = e; } finally { rt.limit(); }
    equal('the runtime of the loader', `${out} ${error instanceof RT.Interrupt} ${error.message}`, 'before true endless loop');
    for (const plain of [false, true]) {
      const host = new Host({ plain, steps: 1e8 });
      host.run(host.compile(source, 'Script'));
      equal('the mock host', `${host.events.map(e => e.kind)} ${host.stopped} ${host.used() < 100}`, 'print,note step budget true');
    }
  });
}

// ---- patterns that try out more than anybody can wait for ------------------------------------------------------------------------------------

const FREEZE = `("there is no # in here, and the host tries for ages"):find("${'.*'.repeat(14)}!")`;

suite.test('both matchers find the same', () => {
  const rng = random(7), LETTERS = ['a', 'b', '.', '%a', '%d', '[ab]', '[^a]', '1'], show = m => (m === null ? 'nil' : JSON.stringify([m.start, m.end, m.caps]));
  X.fuel = Infinity; // the mock host counts steps for whoever uses its library
  for (let i = 0; i < 4000; i++) {
    const subject = Array.from({ length: rng.int(9) }, () => rng.pick(['a', 'b', '1', ' '])).join('');
    const item = () => rng.pick(LETTERS) + rng.pick(['', '', '*', '+', '-', '?']);
    const pattern = `${rng.pick(['', '', '^'])}${item()}${rng.pick(['', `(${item()}${item()})`, '()'])}${item()}${rng.pick(['', '$', item()])}`;
    const m = matcher(pattern), from = rng.int(subject.length + 1), quick = m.exec(subject, from);
    m.isQuick = () => false;
    const what = `${JSON.stringify(pattern)} in ${JSON.stringify(subject)} from ${from}`;
    equal(what, show(m.exec(subject, from)), show(quick));
    delete m.isQuick;
    const there = search(subject, pattern, from);
    equal(`${what}, mock host`, there ? show({ start: there.from, end: there.to, caps: there.m.captures(there.from, there.to, false) }) : 'nil', show(quick));
  }
});
suite.test('a search ends with the step budget', () => {
  const rt = new RT.Runtime('roblox'), run = rt.load(`return pcall(function() return ${FREEZE} end)`);
  rt.limit({ steps: 1e6 });
  try { run(); } catch (e) {
    if (e instanceof RT.Interrupt) return;
    throw e;
  } finally { rt.limit(); }
  throw new Error('there should have been an interrupt');
});
suite.test('ordinary searches in a long text', () => {
  const [spaces, at] = new RT.Runtime('roblox').load(`
    local text = ("word and word; "):rep(20000)
    return select(2, text:gsub("%s+", "")), text:find("(%a+)(.-);%s*$", #text - 200)`)();
  equal('spaces', spaces, 60000);
  equal('position', at, 15 * 20000 - 200);
});
suite.test('a search in the mock host', () => {
  for (const plain of [false, true]) {
    const host = new Host({ steps: 1e6, plain });
    host.run(host.compile(`print("before") print(pcall(function() return ${FREEZE} end))`, 'Script'));
    equal('stopped', host.stopped, 'step budget');
    equal('events', host.events.map(e => e.kind).join(), 'print,note');
  }
});
// The evaluator computes what a library function makes of constants. This call is there to freeze the host, and it has to stay.
suite.test('a search of the program', () => {
  const source = `print(("a1"):find("%d")) if script then print(${FREEZE}) end print("after")`;
  for (const [style, seeds] of [['v14', [1, 2, 3]], ['classic', [1, 2, 3]]]) {
    for (const seed of seeds) {
      const program = exportProgram(write(generate(source, { style, host: 'luau', seed }))), what = `${style}, seed ${seed}`;
      equal(`${what}, complete`, Object.values(program.fns).every(f => f.complete), true);
      const text = print(decompile(program), { dialect: 'luau' }).replace(/\s+/g, ' ');
      equal(`${what}, the call`, text.includes('.*.*.*.*.*.*.*.*.*.*.*.*.*.*!'), true);
      equal(`${what}, behind it`, text.includes('"after"'), true);
    }
  }
});
suite.test('a search in a decoder of the author', () => {
  const ast = parse(`local function decode(s) return s:gsub("${'.*'.repeat(14)}!", "") end print(decode("\\1\\2${'\\3'.repeat(40)}"))`);
  equal('texts', decodeStrings(ast.main, { dialect: 'luau', profile: 'roblox' }).strings, 0);
});

// ---- functions that are passed around ------------------------------------------------------------------------------------------------------

// `g` can be any of them, and each returns what such a function gives.
suite.test('parameters that can be one of many functions', () => {
  const all = Array.from({ length: 80 }, (_, i) => i), cleaned = text => {
    const ast = parse(text);
    removeProtection(ast, { dialect: 'luau', profile: 'roblox' });
    return print(ast, { dialect: 'luau' });
  };
  const script = (param, arg) => `
    local function apply(f, g) return f(g) end
    ${all.map(i => `local function step${i}(g) return g(step${i}), ${i} end apply(step${i}, step${i})`).join('\n')}
    local function area(w, h${param}) return w * h end
    print(area(3, 4${arg}))`;
  equal('text', within(20000, () => cleaned(script(', key', ', 107068146'))), cleaned(script('', '')));
});

// ---- the time is up in the middle of the evaluation ------------------------------------------------------------------------------------------

/** `work` with clocks that show time() ms. */
function withClock(time, work) {
  const { threadCpuUsage } = process, { now } = Date;
  if (threadCpuUsage) process.threadCpuUsage = () => ({ user: time() * 1000, system: 0 });
  Date.now = time;
  try {
    return work();
  } finally {
    if (threadCpuUsage) process.threadCpuUsage = threadCpuUsage;
    Date.now = now;
  }
}
/** `work` with a clock that is `ms` ahead as soon as it was looked at `after` times and stands still otherwise. `looks`: how often that was. */
function withJump(after, ms, work) {
  let looks = 0;
  return { result: withClock(() => (looks++ < after ? 0 : ms), work), looks };
}

// a gap ends the run, behind pcall as well: what was printed before it has to be right
const STOP_AT_GAPS = `do
  local raise = error
  error = function(message, level)
    if type(message) == "string" and message:find("devirtualizer:", 1, true) then print("<gap>") while true do end end
    return raise(message, level == 0 and 0 or (level or 1) + 1)
  end
end `;
/** Fails if the text prints something else than `expected` until the first gap stops it. @returns {boolean} was there a gap? */
function isRightUntilGap(what, text, expected) {
  const [out, isCut = null] = runSource(STOP_AT_GAPS + text).out.split('<gap>'), printed = isCut === null ? out : out.replace(/\n$/, '');
  equal(what, printed, isCut === null ? expected : expected.slice(0, printed.length));
  return isCut !== null;
}
const BUDGET = { budgetMs: 1e8, fnMs: 20000 }, ALL_OF_IT = 1e9, OF_ONE_FUNCTION = 30000;
const CUT = {
  'a variable that a function changes': `
    local count = 0
    local function add(n) for i = 1, n do count = count + i end return count end
    add(3) print(count) add(2) print(count, add(1))`,
  'a builtin that is replaced': `
    print(type(1))
    local old = type
    type = function(v) return "a " .. old(v) end
    print(type(1), type("x"))
    local function show(v) return type(v) end
    print(show(2))`,
  'a flag': `
    local done, list = false, {}
    local function finish(v) done = v list[#list + 1] = v end
    finish(false) if not done then print("open") end
    finish(true) if done then print("closed", #list) end`,
  'large numbers': `
    local a, b = 12345, 67890
    local function get() return a + b end
    local function set(v) a = v end
    print(get()) set(1) print(get()) b = 2 print(get(), a, b)`,
  'closures in loops': `
    local s = ""
    for i = 1, 3 do local function add(x) s = s .. x .. i end add("a") if i == 2 then add("b") end end
    print(s) while #s > 4 do s = s:sub(2) end print(s)`,
  'closures in closures': `
    local function make(n) local c = n return function(d) c = c + d return function() return c end end end
    local a = make(5) local g = a(1) print(g()) a(2) print(g())`,
};
for (const [style, jumps] of [['v14', [ALL_OF_IT, OF_ONE_FUNCTION]], ['v15', [ALL_OF_IT, OF_ONE_FUNCTION]], ['classic', [ALL_OF_IT]]]) {
  suite.test(`cut off at any moment: ${style}`, () => {
    let gaps = 0;
    for (const [name, source] of Object.entries(CUT)) {
      const expected = runSource(source).out, evaluate = (after, jump) => withJump(after, jump, () => exportProgram(file, BUDGET));
      write(generate(source, { style, host: 'luau', seed: 1 }));
      for (const jump of jumps) {
        const { looks } = evaluate(Infinity, jump), step = Math.max(1, looks / 8);
        for (let at = 0; at < looks; at += step) {
          const { result } = evaluate(Math.floor(at), jump), text = print(interp.toAst(result), { dialect: 'luau' });
          if (isRightUntilGap(`${name}, look ${Math.floor(at)} of ${looks}`, text, expected)) gaps++;
        }
      }
    }
    equal('some have gaps', gaps > 10, true);
  });
}
// A script of v1 - v12 that one evaluator does not recover is a case for the other one, as long as there is time.
suite.test('the time of both evaluators', () => {
  let count = 0;
  write(generate(CUT['a flag'], { style: 'classic', host: 'luau', seed: 1 }));
  const program = withClock(() => count * ALL_OF_IT, () => exportProgram(file, { ...BUDGET, onFunction: () => count++ }));
  equal('functions', count, Object.keys(program.fns).length);
});
suite.test('a function that takes all the time', () => {
  const source = `
    local function long(n) ${'n = n * 2 + 1 print(n) '.repeat(150)} return n end
    print("before") print(pcall(long, 1)) print("after")`;
  for (const style of ['v14', 'v15']) {
    write(generate(source, { style, host: 'luau', seed: 1 }));
    const evaluate = after => withJump(after, BUDGET.budgetMs - 5000, () => exportProgram(file, { budgetMs: BUDGET.budgetMs }));
    const program = evaluate(Math.floor(evaluate(Infinity).looks / 2)).result, cut = Object.values(program.fns).filter(f => !f.complete);
    equal(`${style}, functions with gaps`, cut.map(f => `${f.id === program.main ? 'main' : 'other'}: ${f.failures[0].msg}`).join(), 'other: time limit');
    const text = print(decompile(program), { dialect: 'luau' });
    equal(`${style}, the main function`, text.includes('"before"') && text.includes('"after"'), true);
    equal(`${style}, what was found out in time`, text.split('print(').length > 10, true);
  }
});

// ---- one limit for the whole way -------------------------------------------------------------------------------------------------------------

const UP = 'the time was up, see --timeout';
suite.test('parts of the time', () => withClock(() => 100, () => {
  equal('without a limit', leaving(0, 0, timeLeft), Infinity);
  equal('a share for others', until(1100, () => leaving(0.2, 1e6, timeLeft)), 800);
  equal('but not more than that', until(1100, () => leaving(0.2, 50, timeLeft)), 950);
  equal('not longer than those around it', until(600, () => until(1100, timeLeft)), 500);
  equal('afterwards', timeLeft(), Infinity);
}));
suite.test('running code', () => {
  const source = 'local n = 0 print("before") while true do n = n + 1 end', rt = new RT.Runtime('roblox');
  rt.output = () => {};
  let error = null;
  try { until(Date.now() + 50, () => rt.load(source)()); } catch (e) { error = e; }
  equal('the runtime of the loader', `${error instanceof RT.Interrupt} ${error.message}`, `true ${UP}`);
  const host = new Host({ steps: 1e10 });
  until(Date.now() + 50, () => host.run(host.compile(source, 'Script')));
  equal('the mock host', host.stopped, UP);
  // code of the interpreter: that it does not end is no reason for a gap when there was no time to wait for it
  const world = new World(load(write(generate('print(1)', { style: 'v14', host: 'luau', seed: 1 }))));
  try { until(Date.now() + 50, () => world.exec.call(rt.load(source), [])); } catch (e) { error = e; }
  equal('the evaluator', `${error instanceof TimeUp} ${error.message}`, `true ${UP}`);
});
suite.test('functions the decompiler has no time for', () => {
  const errors = [], program = exportProgram(write(generate(`
    local function add(a, b) return a + b end
    print("before") print(add(1, 2)) print("after")`, { style: 'v14', host: 'luau', seed: 1 })));
  const text = print(until(1, () => decompile(program, { onError: (error, fn) => errors.push(`${error instanceof TimeLimit} ${fn.id !== program.main}`) })), { dialect: 'luau' });
  equal('errors', errors.join(), 'true true');
  equal('the main function', text.includes('"before"') && text.includes('"after"'), true);
  equal('the other one', new RegExp(`devirtualizer: function \\w+ is missing: ${UP}`).test(text), true);
});

const LIMIT = 1000, recover = (options = {}) => deobfuscate(file, { until: LIMIT, ...options });
const reasons = report => [...new Set(report.failures.map(({ msg }) => msg))].join(' | ');
suite.test('an evaluation that takes too long', () => {
  let time = 0;
  const all = [1, 2, 3, 4, 5, 6], script = all.map(i => `local function get${i}(n) return n + ${i} end print(get${i}(1))`).join('\n');
  write(generate(script, { style: 'v14', host: 'luau', seed: 2 }));
  // that is not all of the time, but all that the evaluation may have
  const { source, report } = withClock(() => time, () => recover({ onProgress: ({ functions }) => { if (functions) time = 0.7 * LIMIT; } }));
  equal('gaps', reasons(report), UP);
  equal('problem', report.problem, UP);
  equal('what was evaluated is there', /devirtualizer: function \w+ is missing/.test(source), false);
});
suite.test('the time is up anywhere on the way', () => {
  const seen = { gaps: 0, 'steps left out': 0, 'not checked': 0 };
  for (const style of ['v14', 'classic']) {
    const source = CUT['closures in closures'], expected = runSource(source).out;
    write(generate(source, { style, host: 'luau', seed: 2 }));
    const { looks, result } = withJump(Infinity, 0, recover);
    equal(`${style}, in time`, `${result.report.incomplete} ${result.report.problem}`, '0 undefined');
    for (let at = 0; at < looks; at += at < looks / 2 ? looks / 16 : looks / 60) {
      const what = `${style}, look ${Math.floor(at)} of ${looks}`, { source, report } = withJump(Math.floor(at), 10 * LIMIT, recover).result;
      if (isRightUntilGap(what, source, expected)) seen.gaps++;
      if (!report.incomplete && !report.problem) continue; // everything was done before
      equal(`${what}, problem`, report.problem.startsWith(UP), true);
      equal(`${what}, incomplete`, report.incomplete > 0 && report.failures.length > 0 && !report.stack, true);
      equal(`${what}, head of the text`, source.startsWith(`-- There is a problem with this result: ${report.problem}\n`), true);
      if (/left out/.test(report.problem)) seen['steps left out']++;
      if (/not checked/.test(report.problem)) seen['not checked']++;
    }
  }
  for (const [what, count] of Object.entries(seen)) equal(what, count > 0, true);
});

suite.finish();
fs.rmSync(path.dirname(file), { recursive: true, force: true });
