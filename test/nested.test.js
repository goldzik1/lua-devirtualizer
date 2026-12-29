'use strict';
/*
 * Scripts whose author protected something that was protected already: the program holds the loader of another program, or a protected script as a
 * text. First the two steps of lib/vm/nested.js on short sources: finding the calls that start such programs, and putting their statements there.
 * Then the texts that lib/vm/texts.js finds. Then whole scripts that test/vmgen has protected twice: they are recovered and run, and have to do
 * what their source does.
 */
const path = require('path');
const { Suite, runSource, same, firstDifference } = require('./harness');
const { generate } = require('./vmgen');
const { Threads } = require('./vmgen/threads');
const { load } = require('../lib/vm/load');
const { takeOut, placesIn, putIn } = require('../lib/vm/nested');
const { textsIn } = require('../lib/vm/texts');
const { walk } = require('../lib/dec/scope');
const { quoted, syntaxOf } = require('../lib/lang/literals');
const { parse } = require('../lib/lang/parser');
const { print } = require('../lib/lang/printer');

const suite = new Suite('nested');
const text = ast => print(ast, { dialect: 'luau' }).trim();
const statements = source => parse(source).main.body;

// ---- putting programs in ----------------------------------------------------------------------------------------------------------------------------

const PROGRAMS = {
  'without a result': 'local text = "in" print(text)',
  'with its arguments': 'print("in", ...)',
  'with results on two ways': 'local a, b = ... if a then return a end print("no a") return b, 2',
  'that ends in a loop': 'for i = 1, 3 do if i == 2 then return end print("in", i) end',
  'that hands its arguments on': 'return ...',
  'whose variables have names from outside': 'local text, result = 1, 2 print(text, result)',
};
const PLACES = {
  'the last statement': 'print("before") PROGRAM(...)',
  'the last statement, with results': 'print("before") return PROGRAM(...)',
  'a statement in the middle': 'local text = "outside" PROGRAM() print(text)',
  'a statement with arguments': 'local n = 5 PROGRAM(n, "x") print(n)',
  'a value': 'local result = PROGRAM(1, 2) print("after", result)',
  'several values': 'print("values", PROGRAM(nil, 3))',
  'one value of several': 'print((PROGRAM(4, 5)))',
  'arguments that are calls': 'local function f() print("f") return 7 end PROGRAM(f(), f()) print("after")',
  'a function': 'local function f(...) return PROGRAM(...) end print(f(1)) print(f(nil, 5))',
  'a function with parameters': 'local function f(a, ...) print(a) return PROGRAM(a, ...) end print(f(1)) print(f(nil, 5))',
  'a branch of a function': 'local function f(x, ...) if x then return PROGRAM(...) end print("rest") return "end" end print(f(true, 1), f(false, 2))',
  'a loop': 'for i = 1, 2 do PROGRAM(i) end print("after")',
  'a function that is passed on': 'print(pcall(function(...) return PROGRAM(...) end, 1, 2))',
  'a function that is called at once': 'print("before") print((function(...) return PROGRAM(...) end)(nil, 4))',
  'a table': 'local list = { PROGRAM(8, 9) } print(#list, list[1])',
};
for (const [kind, program] of Object.entries(PROGRAMS)) {
  suite.test(`a program ${kind}`, () => {
    for (const [place, source] of Object.entries(PLACES)) {
      const ast = parse(source), wanted = runSource(`local function PROGRAM(...) ${program} end ${source}`);
      putIn(ast, 'PROGRAM', statements(program));
      const got = runSource(text(ast));
      if (!same(wanted, got) || /PROGRAM/.test(text(ast))) throw new Error(`as ${place}: ${firstDifference(wanted, got)}\n${text(ast)}`);
    }
  });
}
suite.test('no function around a program that needs none', () => {
  const shape = (source, program) => { const ast = parse(source); putIn(ast, 'PROGRAM', statements(program)); return text(ast).replace(/\s+/g, ' '); };
  const equal = (got, wanted) => { if (got !== wanted) throw new Error(`${got}\n        instead of ${wanted}`); };
  equal(shape('print(1) return PROGRAM(...)', 'local a = ... return a'), 'print(1) local a = ... return a');
  equal(shape('print(1) return (function(...) return PROGRAM(...) end)(...)', 'print(2)'), 'print(1) print(2)');
  equal(shape('PROGRAM() print(1)', 'local a = 2 print(a)'), 'do local a = 2 print(a) end print(1)');
  equal(shape('if x then return PROGRAM() end print(1)', 'print(2)'), 'if x then print(2) return end print(1)');
  equal(shape('pcall(function(...) return PROGRAM(...) end)', 'return 2'), 'pcall(function(...) return 2 end)');
});
suite.test('a program with more variables than there is room for', () => {
  const locals = prefix => Array.from({ length: 150 }, (_, i) => `local ${prefix}${i} = ${i}`).join(' '), ast = parse(`${locals('a')} print(a1) return PROGRAM(...)`);
  putIn(ast, 'PROGRAM', statements(`${locals('b')} print(b2)`));
  if (!/return \(function\(\.\.\.\)/.test(text(ast))) throw new Error('its variables stand beside those of the program around it');
});

// ---- finding them -----------------------------------------------------------------------------------------------------------------------------------

const SOURCE = 'local list = { "inside" } print(list[1], ...)';
const loader = (style, features = {}, seed = 1) => generate(SOURCE, { style, features, seed, base: 'plain' });
const LOADERS = { classic: loader('classic'), v14: loader('v14'), v15: loader('v15'), stage: loader('v14', { stage: true }) };
/** What is left of a source when the programs in it are taken out, those that start as PROGRAM(arguments). */
function without(source, ast = parse(source)) {
  const found = takeOut(ast, {
    dialect: 'luau',
    start: chunk => { try { return load(null, { input: { source: chunk, ast: parse(chunk), version: null } }); } catch (e) { if (e.expected) return null; throw e; } },
    accept: () => ({}),
  });
  if ([...placesIn(ast)].join() !== found.map(({ name }) => name).join()) throw new Error('the names do not fit the places');
  return text(ast).replace(/program inside \d+/g, 'PROGRAM').replace(/\s+/g, ' ');
}
const finds = (what, source, wanted, ast) => suite.test(what, () => {
  const got = without(source, ast);
  if (got !== wanted) throw new Error(`${got.slice(0, 1000)}\n        instead of ${wanted}`);
});
for (const [style, code] of Object.entries(LOADERS)) {
  finds(`${style}: the whole script`, code, 'return PROGRAM(...)');
  finds(`${style}: behind other statements`, `local name = "x" print(name) ${code}`, 'local name = "x" print(name) return PROGRAM(...)');
  finds(`${style}: in a function that is called twice`, `local function start(...) ${code} end print(start(1)) start(2)`,
    'local function start(...) return PROGRAM(...) end print(start(1)) start(2)');
  finds(`${style}: in a branch`, `if game.PlaceId == 1 then ${code} end print("other place")`, 'if game.PlaceId == 1 then return PROGRAM(...) end print("other place")');
  finds(`${style}: behind a function that was replaced`, `local old = pcall pcall = function(...) print("called") return old(...) end ${code}`,
    'local old = pcall function pcall(...) print("called") return old(...) end return PROGRAM(...)');
}
for (const style of ['classic', 'v14', 'v15']) {
  finds(`${style}: for a host without getfenv`, `local name = "x" print(name) ${generate(SOURCE, { style, seed: 1, base: 'plain', host: 'lua54' })}`,
    'local name = "x" print(name) return PROGRAM(...)');
}
finds('two programs', `local function first(...) ${LOADERS.v14} end local function second(...) ${LOADERS.v15} end first() second(...)`,
  'local function first(...) return PROGRAM(...) end local function second(...) return PROGRAM(...) end first() second(...)');

// v1 to v12 end like this: their program gets no arguments, whatever the script gets
const deaf = LOADERS.classic.replace(/, \.\.\.\)\s*$/, ')');
finds('a program without arguments', `print("x") ${deaf}`, 'print("x") return PROGRAM()');
finds('a program without arguments in a function that has some', `local function f(...) ${deaf} end f(1, 2)`, 'local function f(...) return PROGRAM() end f(1, 2)');
finds('a program that is passed on', `print(pcall(${LOADERS.v14.replace(/^\s*return/, '').replace(/\(\.\.\.\)\s*$/, '')}, 1))`,
  'print(pcall(function(...) return PROGRAM(...) end, 1))');

// the tree of the decompiler can have statements behind `return`, which cannot be written down
const unreachable = parse(`local function same(x) do return x end return x end return same(${LOADERS.v14.replace(/^\s*return/, '').replace(/\(\.\.\.\)\s*$/, '')})(...)`);
walk(unreachable.main.body, { block: list => list.forEach((s, i) => { if (s.t === 'do') list.splice(i, 1, ...s.b); }) });
finds('statements that never run', null, 'return PROGRAM(...)', unreachable);

// what must not be taken for the start of a program, or not be taken away with it
const [PAYLOAD] = LOADERS.classic.match(/"\\27LPH(?:\\[^]|[^"\\])*"/);
const run = LOADERS.classic.slice(0, LOADERS.classic.lastIndexOf('return')), start = data => LOADERS.classic.slice(LOADERS.classic.lastIndexOf('return')).replace(PAYLOAD, () => data);
const stays = (what, source) => suite.test(what, () => {
  const ast = parse(source), before = text(ast), { main } = ast, found = without(source);
  if (/PROGRAM/.test(found)) throw new Error(`a program was found: ${found.slice(-300)}`);
  takeOut(ast, { dialect: 'luau', start: () => null, accept: () => null });
  if (text(ast) !== before || ast.main !== main) throw new Error('the code has changed');
});
stays('an encoded text that is an argument', `${run} local function start(data, ...) ${start('data')} end start(${PAYLOAD}, 1) start("other", 2)`);
stays('an encoded text that changes', `${run} local data = "" for i = 1, 2 do data = data .. ${PAYLOAD} print((function(...) ${start('data')} end)(i)) end`);
stays('a choice that depends on the host', `${run} local data = ${PAYLOAD} if game.PlaceId == 1 then data = "" end ${start('data')}`);
stays('something is printed before the program', `${run} local data = (function() print("author") return ${PAYLOAD} end)() ${start('data')}`);
stays('a protected script as a text', `local code = ${JSON.stringify(LOADERS.v14).replace(/\\u00../g, m => `\\x${m.slice(4)}`)} loadstring(code)(...)`);
finds('variables of a loader that others use', `${run} print(${LOADERS.classic.match(/^local function ([\w$]+)/m) ? RegExp.$1 : 'print'}) ${start(PAYLOAD)}`.replace(/print\([\w$]+\) return/, 'print("x") return'),
  'print("x") return PROGRAM(...)');

// ---- texts ------------------------------------------------------------------------------------------------------------------------------------------

const compiled = (what, source, wanted) => suite.test(`a text that is ${what}`, () => {
  const got = [...textsIn(parse(source))].map(([code, { nodes, statements, isAlone }]) => {
    if (nodes.some(node => node.v !== code) || statements.some(({ list, s }) => !list.includes(s))) throw new Error('a node or a statement does not fit');
    return `${code}: ${statements.map(({ s }) => s.t).join(' ')}${isAlone ? '' : ', used otherwise'}`;
  }).join('; ');
  if (got !== wanted) throw new Error(`"${got}" instead of "${wanted}"`);
});
compiled('compiled at once', 'loadstring("print(1)")()', 'print(1): call');
compiled('compiled in an expression', 'local ok = pcall(assert(load("print(1)", "=name")), 5)', 'print(1): local');
compiled('compiled in a function', 'local function f(...) if ... then return loadstring("print(1)")(...) end end f(1)', 'print(1): return');
compiled('compiled by a function with two names', 'local run = loadstring or load local again = run again("print(1)")()', 'print(1): call');
compiled('compiled by a function from the environment', 'getgenv().loadstring("print(1)")() _G["load"]("print(2)")()', 'print(1): call; print(2): call');
compiled('compiled by a protected call', 'local ok, f = pcall(loadstring, "print(1)")', 'print(1): local');
compiled('compiled twice', 'local code = "print(1)" print("x") loadstring(code)() loadstring(code)(2)', 'print(1): local');
compiled('compiled at two places', 'loadstring("print(1)")() loadstring("print(1)")(2)', 'print(1): call call');
compiled('used otherwise as well', 'local code = "print(1)" print(#code) loadstring(code)()', 'print(1): local, used otherwise');
compiled('not certain to be compiled', 'local code = "print(1)" if x then code = "print(2)" end loadstring(code)()', '');
compiled('compiled by something else', 'local function run(f) return f("print(1)") end run(loadstring) game.load("print(2)")', '');
compiled('compiled by a function that was replaced', 'local old = loadstring loadstring = function(code) print(#code) return old(code) end loadstring("print(1)")()', '');
compiled('compiled by a function that was replaced in the environment', 'getgenv().loadstring = print loadstring("print(1)")', '');
compiled('compiled by a function with a hook', 'hookfunction(loadstring, function(code) print(#code) end) loadstring("print(1)")', '');
compiled('no script', 'loadstring("print(")', '');

// ---- whole scripts ----------------------------------------------------------------------------------------------------------------------------------

const INNER = `
  local n = ...
  local function add(a, b) return a + b end
  for i = 1, 3 do print("inner", add(i, 10), n) end
  return "done"`;
const protect = (source, style, features = {}) => generate(source, { style, features, seed: 1, base: 'plain' });
const inner = (style, features) => protect(INNER, style, features);

/** `code` as a function that the author kept out of the virtual machine or not, called between two other statements */
const between = (code, isKept) => `
  print("before")
  local result = ${isKept ? 'LPH_NO_VIRTUALIZE' : ''}(function(...) ${code}\nend)(5)
  print("after", result)`;

/** `code` as a text for loadstring */
const asText = code => quoted(code, syntaxOf('luau'));
const fromText = code => `print("before") local result = loadstring(${asText(code)})(5) print("after", result)`;
/** The version byte of the program becomes another one than its interpreter expects. `but`: a program in it that stays what it is */
const damage = (code, but = '') => code.replace(/("LPH.{8})[^]{40}/g, (all, start) => (but.includes(all) ? all : start));

const STYLES = ['classic', 'v14', 'v15'];
const CASES = [
  // the statements of these loaders stand in the branches of a loop, like those of the helpers that Luraph adds
  ...[['v14', { states: true }], ['v15', { flow: true }]].flatMap(([style, features]) => ['v14', 'v15'].map(outer => ({
    title: `a flattened loader of ${style} outside of the virtual machine of ${outer}`,
    source: between(inner(style, features), true), style: outer,
  }))),
  ...STYLES.flatMap(style => STYLES.map(outer => ({ title: `${style} in the virtual machine of ${outer}`, source: between(inner(style), false), style: outer }))),
  ...STYLES.flatMap(style => ['v14', 'v15'].map(outer => ({ title: `${style} outside of the virtual machine of ${outer}`, source: between(inner(style), true), style: outer }))),
  { title: 'protected twice, nothing else', source: inner('v14'), style: 'v15' },
  { title: 'protected three times', source: between(protect(between(inner('classic'), false), 'v14'), true), style: 'v15', programs: 2 },
  { title: 'protected three times, always outside of the virtual machine', source: between(protect(between(inner('v15'), true), 'v14'), true), style: 'v15', programs: 2 },
  { title: 'the last statement', source: `print("before") ${inner('v15')}`, style: 'v14' },
  { title: 'in a function that is called twice', source: `local function start(...) ${inner('v14')} end print(start(1)) print(start(2))`, style: 'v14' },
  { title: 'in a branch', source: `for i = 1, 2 do if i == 2 then print((function(...) ${inner('v14')} end)(i)) end end print("end")`, style: 'v15' },
  { title: 'the same program at two places', source: `print((function(...) ${inner('v14')} end)(1)) print((function(...) ${inner('v14')} end)(2))`, style: 'v14' },
  { title: 'two programs', source: `print((function(...) ${inner('v14')} end)(1)) print((function(...) ${inner('classic')} end)(2))`, style: 'v15', programs: 2 },
  { title: 'behind a function that was replaced',
    source: `local old = pcall pcall = function(...) return old(...) end print(pcall(print, 1), pcall ~= old) ${between(inner('v14'), true)}`, style: 'v14' },
  { title: 'a damaged program', source: between(damage(inner('v14')), true), style: 'v14', damaged: true },
  { title: 'a program that stops with an error of several lines', style: 'v14', damaged: true,
    source: between(inner('v14').replace('\n', () => `\nif #"x" == 1 then error("one\\rprint('two')--\\nprint('three')", 0) end\n`), true) },
  ...STYLES.flatMap(style => STYLES.map(outer => ({ title: `${style} in a text of ${outer}`, source: fromText(inner(style)), style: outer }))),
  { title: 'in a text, nothing else', source: `return loadstring(${asText(inner('v14'))})(...)`, style: 'v15' },
  { title: 'in a text that is compiled twice', source: `local code = ${asText(inner('v14'))} print(loadstring(code)(1)) print(loadstring(code)(2))`, style: 'v14' },
  { title: 'in a text in a function', source: `local function start(...) return loadstring(${asText(inner('v14'))})(...) end print(start(1)) print(start(2))`, style: 'v15' },
  { title: 'in a text at two places', source: `print(loadstring(${asText(inner('v14'))})(1)) print(pcall(loadstring(${asText(inner('v14'))}), 2))`, style: 'v14' },
  { title: 'in a text of a program in a text', source: fromText(protect(fromText(inner('classic')), 'v14')), style: 'v15', programs: 2 },
  { title: 'in a text of a program inside', source: between(protect(fromText(inner('v15')), 'classic'), false), style: 'v14', programs: 2 },
  { title: 'inside of a program in a text', source: fromText(protect(between(inner('v14'), true), 'v14')), style: 'v14', programs: 2 },
  { title: 'in a text that is damaged', source: fromText(damage(inner('v14'))), style: 'v14', damaged: true },
  // files whose own code is not protected
  ...STYLES.flatMap(style => Object.entries({
    'in a function that is called twice': `local function start(...) ${inner(style)}\nend print(start(1)) print(start(2))`,
    'in a branch': `for i = 1, 2 do if i == 2 then print((function(...) ${inner(style)}\nend)(i)) end end print("end")`,
    'passed on as a function': `print("before") print(pcall(function(...) ${inner(style)}\nend, 5)) print("after")`,
    'in a text': fromText(inner(style)),
    'behind a function that was replaced': `local old = pcall pcall = function(...) return old(...) end print(pcall(print, 1), pcall ~= old) ${inner(style)}`,
    'behind statements in a function': `return (function(...) local n = select("#", ...) if n < 5 then print("few", n) end ${inner(style)}\nend)(...)`,
  }).map(([place, source]) => ({ title: `${style} in a file, ${place}`, source, style: null }))),
  // the first function of these is a prologue: only the arguments of the script tell which one is the program, and nobody here gives it any
  ...['v14', 'v15'].flatMap(style => Object.entries({
    'the whole file': [text => `return assert(loadstring(${text}, "=name"))()`, 0],
    'a statement between others': [text => `print("before") loadstring(${text})() print("after")`, 0],
    'started by another function': [text => `print("before") print(pcall(loadstring(${text})))`, 1],
    'in variables': [text => `local code = ${text} local start = loadstring(code) if start then print(start()) end`, 1],
    'with a statement of its own': [text => `print("before") loadstring(${text})() print("after")`, 1, 'print("its own") '],
  }).map(([place, [write, programs, front = '']]) => ({
    title: `${style} with a prologue in a text, ${place}`, source: write(asText(front + inner(style, { bootstrap: true }))), style: null, programs,
  }))),
  { title: 'two programs in a file whose statements start them in turn', style: null, programs: 2,
    source: `local function a(...) ${inner('v14')}\nend local function b(...) ${inner('classic')}\nend a(1) b(2) print(a(3))` },
  { title: 'inside of a program in a file', source: between(protect(between(inner('v14'), true), 'v15'), false), style: null, programs: 2 },
  { title: 'inside of a damaged program in a file', source: `print((pcall(function(...) ${damage(protect(between(inner('v14'), true), 'v15'), inner('v14'))}\nend)))`,
    style: null, programs: 2, damaged: true },
  { title: 'in a file with a damaged one', source: `print(pcall(function(...) if #tostring(1) > 1 then ${damage(inner('v14'))}\nend end)) ${between(inner('v15'), false)}`,
    style: null, programs: 2, damaged: true },
  { title: 'in a text that is compared as well',
    source: `local code = ${asText(inner('v14'))} local function isIt(text) return text == code end print(isIt("x"), isIt(nil)) print(loadstring(code)(1))`, style: 'v14',
    damaged: true },
];

async function main() {
  const threads = new Threads(path.join(__dirname, 'vmgen', 'recover.js'), { width: 2, seconds: 120, stackSizeMb: 200 });
  await Promise.all(CASES.map(async ({ title, programs = 1, damaged = false, ...job }) => {
    const { failed, problems, result, report } = await threads.run({ seed: 1, base: 'plain', host: 'luau', ...job });
    const wrong = failed ? [failed] : problems.filter(text => !(damaged && /^incomplete/.test(text)));
    if (!failed && report) {
      const { inside = [], functions, complete, incomplete, failures } = report, told = inside.map(({ error }) => error).filter(Boolean);
      if (inside.length !== programs || told.length !== (damaged ? 1 : 0)) wrong.push(`programs inside: ${JSON.stringify(inside)}`);
      if (/LPH/.test(result) !== damaged) wrong.push(damaged ? 'the loader is gone' : 'a loader is left in the result');
      const [head] = result.split('\n'), reason = damaged && told[0].split(/[\r\n]/)[0];
      const isTold = head.includes(damaged ? `could not be recovered, its loader is still there: ${reason}` : 'a comment marks its place') || programs !== 1;
      if (!isTold) wrong.push(`head: ${result.slice(0, 300)}`);
      if (damaged && (incomplete !== 1 || functions - complete !== 1 || !failures[0].msg.includes(told[0]))) wrong.push(JSON.stringify(report));
    }
    suite.check(title, !wrong.length, wrong.join('; '));
  }));
  threads.close();
  suite.finish();
}

main();
