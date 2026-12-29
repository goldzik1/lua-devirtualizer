'use strict';
// lib/rt/writer.js and lib/verify/codegen.js turn a script into JavaScript. Nothing of the script may get out of its place in there: its texts belong
// into string literals, its variables in front of a `$`, its numerals become numbers, and its labels, attributes, types and chunk names stay outside.
//
// Programs are compiled twice, with texts and names that mean something in JavaScript or would end a literal, and with harmless ones of the same
// length. The generated sources have to be the same, token by token, apart from what the literals say and what the variables are called. And the
// programs print what has arrived.
//
// lib/rt/pattern.js turns the patterns of string.find into regular expressions. They have to find what the matcher of the mock host finds, which
// reads the pattern itself.
const vm = require('vm');
const { parse, KEYWORDS } = require('../lib/lang/parser');
const RT = require('../lib/rt/runtime');
const { chunkId } = require('../lib/rt/where');
const { matcher } = require('../lib/rt/pattern');
const { createHost } = require('../lib/verify/hosts');
const { X } = require('../lib/verify/exec');
const { Suite } = require('./harness');

const suite = new Suite('generated code');

// ---- the generated sources ----

const generated = [];
const { Script, runInThisContext } = vm;
/** Remembers a source and hands it to V8. An error of V8 would quote all of it. */
function take(code, use) {
  generated.push(code);
  try { return use(); } catch (e) { throw new Error(`the generated source is no JavaScript: ${e.message}`); }
}
vm.Script = function (code, options) { return take(code, () => new Script(code, options)); };
vm.runInThisContext = (code, options) => take(code, () => runInThisContext(code, options));

// strings as JSON writes them, the words the generators themselves put into quotes, numbers, names, operators; no comments, no templates
const TOKEN = new RegExp([
  /"(?:[^"\\\x00-\x1f\u2028\u2029]|\\(?:["\\bfnrt]|u[0-9a-f]{4}))*"/, /'[a-z ]+'/, /\d+(?:\.\d+)?(?:e[-+]\d+)?n?(?![\w$.])/, /[A-Za-z_$][\w$]*/,
  /\/(?![/*])/, /[-+*%<>=!&|^~?:;,.()[\]{}\n ]/,
].map(r => r.source).join('|'), 'y');
const VARIABLE = /^\w+(\$\d+(?:\$c)?)$/;

function tokensOf(code) {
  const out = [];
  for (let at = 0; at < code.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(code);
    if (!m) throw new Error(`nothing the generators write: ${code.slice(Math.max(0, at - 60), at)} >>> ${JSON.stringify(code.slice(at, at + 40))}`);
    out.push(m[0]);
  }
  return out;
}

/** Where the sources of a program differ from those of its harmless twin in more than they may, '' if nowhere; meant: harmless text -> what it stands for. */
function difference(odd, plain, meant) {
  if (odd.length !== plain.length) return `${odd.length} sources instead of ${plain.length}`;
  const alike = (x, y) => {
    if (x === undefined || y === undefined) return false;
    if (x[0] === '"' && y[0] === '"') return JSON.parse(x) === meant(JSON.parse(y));
    return x === y || (VARIABLE.test(x) && VARIABLE.test(y) && VARIABLE.exec(x)[1] === VARIABLE.exec(y)[1]);
  };
  for (const [i, code] of odd.entries()) {
    const a = tokensOf(code), b = tokensOf(plain[i]), around = (list, at) => list.slice(Math.max(0, at - 8), at + 8).join('');
    for (let at = 0; at < Math.max(a.length, b.length); at++) if (!alike(a[at], b[at])) return `${around(a, at)} INSTEAD OF ${around(b, at)}`;
  }
  return '';
}

// ---- programs ----

// The runtime translates what runs in a coroutine once more, into generators; the mock host always writes both.
const inRuntime = (profile, coroutine) => {
  const rt = new RT.Runtime(profile), start = coroutine ? f => rt.env.get('coroutine').get('wrap')(f)[0]() : f => f();
  let out;
  rt.define('print', (...a) => { out.push(a.map(rt.R.tostr).join(' ')); return []; });
  return { label: `runtime, ${profile}${coroutine ? ', coroutine' : ''}`, profile, run(source, chunk = '=chunk', change = () => {}) {
    const ast = parse(source, { dialect: rt.profile.dialect });
    let error;
    change(ast);
    out = [];
    generated.length = 0;
    try { start(rt.compile(ast, chunk)); } catch (e) {
      if (!(e instanceof RT.LuaError)) throw e;
      error = e.value;
    }
    return { out, error, code: generated.slice() };
  } };
};
const inHost = (profile, options) => {
  const host = createHost(profile, options), of = kind => host.events.filter(e => e.kind === kind).map(e => e.args.join(' '));
  return { label: `mock host, ${profile}`, profile, run(source, chunk = '=chunk', change = () => {}) {
    const ast = parse(source, { dialect: host.dialect });
    change(ast);
    host.events.length = generated.length = 0;
    host.run(host.compileAst(ast, chunkId(chunk)));
    return { out: of('print'), error: of('error')[0], code: generated.slice() };
  } };
};
// lib/vm/bootstrap.js watches the variables of a script like this, which adds code to that of the plain host
const probe = ast => ({ shared: new Set(ast.funcs.flatMap(f => [...f.free])), cell: () => ({ v: undefined }) });
/** Both generators in all their styles; run(source, chunk name) -> { out: what it prints, error: of the main chunk, code: generated sources } */
const ENGINES = [inRuntime('roblox'), inRuntime('luajit', true), inRuntime('fivem'), inHost('roblox', { world: 1, instrument: probe }), inHost('fivem')];

const twins = new Map(ENGINES.map(engine => [engine, new Map()]));
function codeOf(engine, source) {
  const known = twins.get(engine);
  if (!known.has(source)) known.set(source, engine.run(source).code);
  return known.get(source);
}

/** Runs a program that is a list of [source, printed lines, text of its last error] and its twin; '' or what is wrong. */
function problemOf(engine, parts, twin, meant, chunk) {
  const program = list => list.map(([source]) => source).join('\n');
  const got = engine.run(program(parts), chunk), expected = parts.flatMap(([, out]) => out).map(String), error = parts[parts.length - 1][2];
  const at = expected.findIndex((x, i) => x !== got.out[i]);
  if (got.error !== error) return `it fails with ${JSON.stringify(got.error)}`;
  if (at >= 0) return `print ${at + 1} gives ${JSON.stringify(got.out[at]).slice(0, 200)}, expected ${JSON.stringify(expected[at]).slice(0, 200)}`;
  if (got.out.length !== expected.length) return `${got.out.length} lines instead of ${expected.length}`;
  return difference(got.code, codeOf(engine, program(twin)), meant);
}

// ---- texts ----

const bytes = (from, to) => String.fromCharCode(...Array.from({ length: to - from + 1 }, (_, i) => from + i));
const TEXTS = [
  '"', "'", '\\', '\\"', '"\\', '\\\\"', '";throw 1;"', "';throw 1;'", '\\";throw 1;//', '\\u0022;throw 1;//', '\\x22',
  '\n', '\r', '\r\n', '\n;throw 1;\n', '\\\n', '\u2028throw 1\u2029', '\x85\xa0', '//', '/*', '*/', '*/throw 1/*', '<!--', '-->', '</script>',
  '`', '`;throw 1;`', '${throw 1}', '`${throw 1}`', '\0', '\x001', '\x01', '\x0112\x02', '\x02', '\x01\x0177\x02\x02',
  '', '0', '-1', '01', '1e3', 'NaN', 'undefined', '__proto__', 'constructor', 'use strict', 'K[0]', '});throw 1;({', '$1$&$$', '%1%%', ']]', '--[[',
  '\ud83d\ude00', ...[23, 24, 120, 121, 200, 201, 3000].map((length, i) => ['"', '\\', '\n"+(()=>{throw 1})()+"'][i % 3].padStart(length, '"')),
].map(text => Buffer.from(text, 'utf8').toString('latin1')).concat(bytes(0, 127), bytes(128, 255), bytes(0, 255));

/** Ways to write a text into a script, null if it cannot be written like that. */
const inEscapes = t => t.replace(/[^]/g, c => '\\' + String(c.charCodeAt(0)).padStart(3, '0'));
const NOTATIONS = [
  t => `"${inEscapes(t)}"`,
  t => `"${t.replace(/["\\\n]/g, c => '\\' + c).replace(/\r/g, '\\r')}"`,
  t => (/\r|\]$/.test(t) ? null : ` [==[\n${t}]==] `),
];

// expressions with a text at every TEXT and what they give; INSIDE is what stands between the quotes
const TEXT_USES = [
  ['TEXT', t => t],
  ['#TEXT', t => t.length],
  ['t[TEXT]', t => t],
  ['({ [TEXT] = 1 })[TEXT]', () => 1],
  ['({ TEXT, 2 })[1]', t => t],
  ['({ 1, [TEXT] = TEXT, 2, TEXT, f() })[TEXT]', t => t],
  ['f(1, TEXT, f())', () => 1],
  ['(TEXT):rep(2)', t => t + t],
  ['(TEXT).len(TEXT)', t => t.length],
  ['TEXT .. TEXT', t => t + t],
  ['TEXT .. 1 .. TEXT', t => `${t}1${t}`],
  ['f(TEXT) .. TEXT', t => t + t],
  ['TEXT .. f(TEXT)', t => t + t],
  ['TEXT == TEXT', () => true],
  ['TEXT ~= f(TEXT)', () => false],
  ['f(TEXT) == TEXT', () => true],
  ['TEXT < f(TEXT)', () => false],
  ['TEXT <= TEXT', () => true],
  ['TEXT and TEXT', t => t],
  ['f(TEXT) or TEXT', t => t],
  ['f(nil) or TEXT', t => t],
  ['not TEXT', () => false],
  ['select(2, pcall(error, TEXT))', t => t],
  ['coroutine.wrap(function(...) return coroutine.yield(..., TEXT) end)(TEXT)', t => t],
  ['(function() while TEXT do return TEXT end end)()', t => t],
  ['(function() repeat local x = TEXT until x == TEXT return TEXT end)()', t => t],
  ['(function() for _, x in ipairs({ TEXT }) do if x == TEXT then return x end end end)()', t => t],
  ['(function() local x x = TEXT return function() x = x .. TEXT return x end end)()()', t => t + t],
  ['(function() u = {} u[TEXT] = TEXT u[TEXT] = u[TEXT] .. TEXT return u[TEXT] end)()', t => t + t],
  ['(function() local a, b = {}, {} a[TEXT], b[TEXT] = TEXT, 1 return a[TEXT] end)()', t => t],
];
const COMPOUND_USES = [
  ['(function() local x = TEXT x ..= TEXT return x end)()', t => t + t],
  ['(function() local x = { [TEXT] = TEXT } x[TEXT] ..= TEXT return x[TEXT] end)()', t => t + t],
];
const TEXT_USES_OF = {
  roblox: [...TEXT_USES, ...COMPOUND_USES,
    ['if TEXT then TEXT else 1', t => t],
    ['`INSIDE{TEXT}INSIDE{1}INSIDE`', t => `${t}${t}${t}1${t}`],
    ['`INSIDE`', t => t],
    ['(function() type T = { [TEXT]: TEXT } | TEXT local x: TEXT = TEXT return x :: TEXT end)()', t => t],
  ],
  fivem: [...TEXT_USES, ...COMPOUND_USES,
    ['t?[TEXT]', t => t],
    ['f(nil)?[TEXT]', () => 'nil'],
    ['f?(TEXT)', t => t],
  ],
};

function textParts(uses, text, write) {
  const put = source => source.split('TEXT').join(write(text)).split('INSIDE').join(inEscapes(text));
  const parts = [['local function f(...) return ... end\nlocal t = { [TEXT] = TEXT }', []], ...uses.map(([use, what]) => [`print((${use}))`, [what(text)]])]
    .map(([source, out]) => [put(source), out]);
  const fails = put('local ok, e = pcall(function()\n  local a, b = TEXT, TEXT\n  return a, b, (nil).x, TEXT\nend)');
  const line = [...parts.map(([source]) => source), fails.slice(0, fails.indexOf('return a, b'))].join('\n').split('\n').length;
  return [...parts, [`${fails}\nprint((tostring(e):gsub("^chunk:(%d+):.*", "%1")))`, [line]], [put('error(TEXT, 0)'), [], text]];
}

for (const [n, engine] of ENGINES.entries()) {
  const uses = TEXT_USES_OF[engine.profile] || TEXT_USES;
  for (const [i, text] of TEXTS.entries()) {
    const way = NOTATIONS[(n + i) % 3], write = way(text) === null ? NOTATIONS[0] : way, harmless = 'q'.repeat(text.length);
    suite.test(`${engine.label}: the text ${JSON.stringify(text).slice(-60)} written as ${write(text).trim().slice(0, 40)}`, () => {
      const problem = problemOf(engine, textParts(uses, text, write), textParts(uses, harmless, write), was => (was === harmless ? text : was));
      if (problem) throw new Error(problem);
    });
  }
}

// ---- names ----

const WORDS = `abstract arguments as async await boolean byte case catch char class console const constructor debugger default delete double enum eval
  export extends final finally float get globalThis hasOwnProperty implements import instanceof int interface isPrototypeOf let long module native new null of
  package private process propertyIsEnumerable protected prototype public require set short static super switch synchronized target this throw
  throws toLocaleString toString transient try typeof undefined valueOf var void volatile with yield Array Error Function Infinity JSON Map Math NaN
  Object Reflect __defineGetter__ __defineSetter__ __dirname __filename __lookupGetter__ __lookupSetter__ __proto__`.match(/\w+/g);
// names with letters beyond ASCII, which LuaJIT has: two of them that look the same as soon as only ASCII is left, and one that starts with a digit then
const LETTERS = ['\xc3\xa9', '\xc3\xa8', '\xe2\x80\xa8', '\xe2\x80\xa9x', '_\xff', 'a\xa0b', '\xc21'];

/** Names of the same length that mean nothing. */
function harmlessNames(names) {
  const seen = new Map();
  return names.map(name => {
    const n = seen.get(name.length) || 0;
    seen.set(name.length, n + 1);
    return name.length === 1 ? 'abcdehjklmopqrsuvwyz'[n] : 'q' + n.toString(36).padStart(name.length - 1, 'q');
  });
}

/** The names at every place a name can have in a script. The program itself uses names like T_1, which no generator does. */
function nameParts(names, profile) {
  const list = names.join(', '), numbers = names.map((_, i) => i + 1);
  const each = (source, out) => names.map((name, i) => [source.replace(/NAME/g, name), out(i + 1)]);
  const parts = [
    // globals
    ...each('NAME = "x" NAME = NAME .. "y" print(NAME) function NAME(...) return ... end print(NAME(1, 2)) NAME = nil', () => ['xy', '1 2']),
    // fields and methods
    [`local T_1 = { ${names.map((name, i) => `${name} = ${i + 1}`).join(', ')} }`, []],
    ...each('print(T_1.NAME, T_1["NAME"]) T_1.NAME = T_1.NAME .. "!" print(T_1.NAME) function T_1:NAME(X_1) return self == T_1, X_1 end print(T_1:NAME(2))',
      n => [`${n} ${n}`, `${n}!`, 'true 2']),
    ...each('T_1.NAME = {} function T_1.NAME.NAME(NAME, ...) return NAME, ... end print(T_1.NAME.NAME(1, 2)) print((T_1.NAME:NAME()) == T_1.NAME)',
      () => ['1 2', 'true']),
    // variables of a block, seen and changed by functions
    [`do local ${list} = ${numbers.join(', ')} print(${list})
      local function F_1() return ${list} end print(F_1())
      local function F_2() ${names.map(name => `${name} = ${name} * 2`).join(' ')} end F_2() print(F_1()) print(${list}) end`,
    [numbers.join(' '), numbers.join(' '), numbers.map(n => 2 * n).join(' '), numbers.map(n => 2 * n).join(' ')]],
    // parameters
    [`do local function F_1(${list}) ${names.map(name => `${name} = ${name} * 3`).join(' ')} return function() return ${list} end end
      print(F_1(${numbers.join(', ')})()) print(coroutine.wrap(function(${list}) return (coroutine.yield(${list})) end)(${numbers.join(', ')})) end`,
    [numbers.map(n => 3 * n).join(' '), numbers.join(' ')]],
    // loops
    [`for ${list} in function(_, X_1) if X_1 == nil then return ${numbers.join(', ')} end end do print(${list}) end`, [numbers.join(' ')]],
    ...each('for NAME = 1, 2 do print(NAME) end for NAME = 5, 1, -4 do NAME = NAME + 1 print((function() return NAME end)()) end', () => [1, 2, 6, 2]),
    ...each('repeat local NAME = 1 until NAME == 1 while true do local NAME = 2 print(NAME) break end', () => [2]),
    // a function that calls itself
    ...each('do local function NAME(X_1) if X_1 == 0 then return "end" end return NAME(X_1 - 1) end print(NAME(2)) end', () => ['end']),
  ];
  if (profile !== 'roblox') {
    parts.push(...each('do local X_1 = 0 ::NAME:: X_1 = X_1 + 1 if X_1 < 3 then goto NAME end print(X_1) end', () => [3]),
      ...each('for X_1 = 1, 2 do if X_1 == 1 then goto NAME end print(X_1) ::NAME:: end', () => [2]));
  } else {
    parts.push(...each('do type NAME = { NAME: "NAME" } local function F_1<NAME>(X_1: NAME): NAME return X_1 :: NAME end print(F_1(1)) end', () => [1]),
      ...each('do @NAME local function F_1(NAME: number) NAME += 1 return if NAME then `{NAME}NAME` else NAME end print(F_1(1):sub(1, 1)) end',
        () => [2]));
  }
  if (profile === 'fivem') {
    parts.push(...each('do local NAME <const>, X_1 <close> = 1, nil print(NAME, X_1) end do local NAME <close> = false print(NAME) end',
      () => ['1 nil', false]),
      [`do local T_2 = { ${names.map((name, i) => `${name} = ${i + 1}`).join(', ')} } local ${list} in T_2 print(${list}) ${list} in T_2 print(${list}) end`,
        [numbers.join(' '), numbers.join(' ')]],
      ...each('do local T_2 = { .NAME } print(T_2.NAME, T_2?.NAME) end', () => ['true true']),
      ...each('do local T_2 = nil print(T_2?.NAME, (T_2?:NAME(1))) defer print(T_1.NAME ~= nil) end end', () => ['nil nil', true]));
  }
  return parts;
}

for (const engine of ENGINES) {
  suite.test(`${engine.label}: names`, () => {
    // whatever the generated code calls something is a name a script can use as well
    const own = engine.run('local T, F = {}, function(...) return ... end for I, V in pairs(T) do T.x = F(V + 1, V .. I, #T, -V) < T[I] end').code;
    const names = [...new Set([...WORDS, ...LETTERS, ...own.flatMap(tokensOf)])]
      .filter(name => /^[A-Za-z_\x80-\xff][\w\x80-\xff]*$/.test(name) && !KEYWORDS.includes(name));
    const harmless = harmlessNames(names), meaning = new Map(harmless.map((name, i) => [name, names[i]]));
    const problem = problemOf(engine, nameParts(names, engine.profile), nameParts(harmless, engine.profile),
      was => was.replace(/^q\w*|^\w$/, name => meaning.get(name) || name));
    if (problem) throw new Error(problem);
  });
}

// ---- chunk names ----

for (const engine of ENGINES) {
  suite.test(`${engine.label}: chunk names`, () => {
    for (const name of TEXTS.flatMap(text => [text, `=${text}`, `@${text}`])) {
      const source = 'local x = 1\nerror("x")', problem = problemOf(engine, [[source, [], `${chunkId(name)}:2: x`]], [[source]], was => was, name);
      if (problem) throw new Error(`${JSON.stringify(name).slice(0, 60)}: ${problem}`);
    }
  });
}

// ---- numbers ----

// In a syntax tree there can be numbers without a numeral: lib/ir/interp.js makes trees of recovered programs.
const DOUBLES = [0, -0, NaN, Infinity, -Infinity, 1, -1, 0.1, -0.1, 5e-324, -5e-324, 1.7976931348623157e308, 1e21, -1e21, 1e-7, 123456789012345680000,
  2 ** 53, -(2 ** 63)];
const NUMBER_USES = [
  ['N', n => n],
  ['-N', n => -n],
  ['-x', n => -n],
  ['1 - N', n => 1 - n],
  ['1 - -N', n => 1 + n],
  ['x - N', n => n - n],
  ['N - x', n => n - n],
  ['-x - -N', n => -n + n],
  ['N * N', n => n * n],
  ['1 / N', n => 1 / n],
  ['N < 1', n => n < 1],
  ['x >= N', n => n >= n],
  ['N == x', n => n === n],
  ['({ N, [2] = N })[2]', n => n],
  ['(function() for i = N, N do return i end end)()', n => (n === n ? n : null)],
  ['(function() for i = 1, N do return i end end)()', n => (n >= 1 ? 1 : null)],
  ['(function() for i = 1, 2, N do return i end end)()', n => (n > 0 ? 1 : null)],
];
const MARK = 12345.5; // stands for the number until the program is parsed
const SPECIAL = { inf: Infinity, '-inf': -Infinity, nan: NaN, '-nan': NaN, nil: null, true: true, false: false };
const readNumber = text => (text in SPECIAL ? SPECIAL[text] : Number(text));

function putNumber(node, n) {
  if (node.t === 'num' && Math.abs(node.v) === MARK) node.v = node.v === MARK ? n : -n;
  for (const [key, x] of Object.entries(node)) if (x && typeof x === 'object' && key !== 'parent' && key !== 'fn') putNumber(x, n);
}

for (const engine of ENGINES.filter(e => e.profile !== 'fivem')) {
  for (const n of DOUBLES) {
    suite.test(`${engine.label}: the number ${Object.is(n, -0) ? '-0' : n}`, () => {
      const source = `local x = N
local function show(v) print(type(v) == "number" and ("%.17g"):format(v) or tostring(v)) end
${NUMBER_USES.map(([use]) => `show((${use}))`).join('\n')}`;
      const { out, error, code } = engine.run(source.replace(/\bN\b/g, MARK), '=chunk', ast => putNumber(ast.main, n));
      if (error !== undefined) throw new Error(`it fails with ${JSON.stringify(error)}`);
      code.forEach(tokensOf);
      for (const [i, [use, what]] of NUMBER_USES.entries()) {
        if (!Object.is(readNumber(out[i]), what(n))) throw new Error(`${use} is ${out[i]}, expected ${what(n)}`);
      }
    });
  }
}

const INTEGERS = {
  fivem: [['9007199254740993', '9007199254740993'], ['0x7fffffffffffffff', '9223372036854775807'], ['0xffffffffffffffff', '-1'],
    ['-0x8000000000000000', '-9223372036854775808'], ['`adder`', '-1216765807']],
  luajit: [['9007199254740993LL', '9007199254740993'], ['-1LL', '-1'], ['0xffffffffffffffffULL', '18446744073709551615']],
};
for (const engine of ENGINES.filter(e => INTEGERS[e.profile])) {
  suite.test(`${engine.label}: integers of 64 bits`, () => {
    const list = INTEGERS[engine.profile];
    const { out, error, code } = engine.run(list.map(([numeral]) => `print((tostring(${numeral}):gsub("U?LL", "")))`).join('\n'));
    code.forEach(tokensOf);
    if (error !== undefined || out.join() !== list.map(([, text]) => text).join()) throw new Error(`${out}, error ${error}`);
  });
}

// ---- patterns ----

const FINDS = [new RT.Runtime('roblox').env, createHost('roblox').G].map(globals => globals.get('string').get('find'));
function found(find, text, pattern) {
  try { return JSON.stringify(find(text, pattern)); } catch (e) {
    if (e.value === undefined) throw e;
    return e.value;
  }
}
/** What stands in a regular expression: escaped characters, sets, captures, quantifiers and what looks around. */
const EXPRESSION = /^(?:\\x[\da-f]{2}|\\[1-9]|\(\?(?:[:=!]|<[=!])|[()[\]^$|*+?-])*$/;

function comparePatterns(label, patterns, text) {
  suite.test(`patterns: ${label}`, () => {
    X.fuel = Infinity; // the mock host counts steps for whoever uses its library
    for (const pattern of patterns) {
      const [got, wanted] = FINDS.map(find => found(find, text, pattern));
      if (got !== wanted) throw new Error(`${JSON.stringify(pattern)} in ${JSON.stringify(text).slice(0, 40)} gives ${got}, expected ${wanted}`);
      const { re } = matcher(pattern);
      if (re && !EXPRESSION.test(re.source)) throw new Error(`${JSON.stringify(pattern)} is the expression ${re.source}`);
    }
  });
}
const SUFFIXES = ['', '*', '+', '-', '?'];
for (const [label, piece] of Object.entries({
  characters: c => c, classes: c => '%' + c, sets: c => `[${c}]`, 'sets of other characters': c => `[^${c}]`, 'classes in sets': c => `[%${c}]`,
  'ranges from': c => `[${c}-z]`, 'ranges to': c => `[!-${c}]`, 'ends of words': c => `%f[${c}]`, 'balanced texts': c => `%b${c}z`,
})) comparePatterns(label, [...bytes(0, 255)].flatMap(c => SUFFIXES.map(suffix => `(${piece(c)}${suffix})`)), bytes(0, 255) + bytes(0, 255));

const PIECES = ['a', '.', '%w', '%z', '%', '%0', '%1', '%2', '(', ')', '()', '(a)', '(.-)', '(?:a)', '(?=', '[', ']', '[]', '[]]', '[^', '[^]]', '[a-', '[a-]', '[%', '[%]',
  '[%a-z]', '%f', '%f[%w]', '%f[%z]', '%b()', '%b', '^', '$', '*', '+', '-', '?', '{2}', '|', '/', '\\', '\\d', '\\1', '\n', '\0', '1'];
const PAIRS = PIECES.flatMap(a => PIECES.map(b => a + b));
const SOME_OF_THREE = PAIRS.flatMap((pair, i) => PIECES.filter((_, n) => (i + n) % 7 === 0).map(piece => pair + piece));
comparePatterns('put together, nothing to find', PAIRS, '');
comparePatterns('put together', [...PAIRS, ...SOME_OF_THREE], 'aa1(a)\\1|/{2}\n\0aa');
comparePatterns('many captures', [31, 32, 33, 40].flatMap(n => ['()', '(a)', '(b)'].map(piece => piece.repeat(n))), 'a'.repeat(50));

suite.finish();
