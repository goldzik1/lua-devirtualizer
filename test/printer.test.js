'use strict';
/*
 * lib/lang/printer.js: the text means exactly what the tree means, in every dialect and at every width, and it looks like
 * written by a person.
 */
const { parse } = require('../lib/lang/parser');
const { print, stringText, qstr } = require('../lib/lang/printer');
const { numberText, syntaxOf } = require('../lib/lang/literals');
const { randomProgram } = require('./names/random');
const { randomTree, generator } = require('./printer/trees');
const { shape } = require('./printer/shape');
const { Runtime } = require('../lib/rt/runtime');
const { Suite } = require('./harness');

const suite = new Suite('printer');
const DIALECTS = ['luau', 'lua51', 'luajit', 'lua52', 'lua53', 'lua54', 'cfx'];
const WIDTHS = [120, 80, 40, 12];

// Prints, parses again and compares the trees; printing the result once more must not change anything
function roundTrip(label, ast, options) {
  const text = print(ast, options), dialect = options.dialect;
  let again;
  try {
    again = parse(text, { dialect });
  } catch (e) {
    return suite.check(label, false, `${e.message}\n${text.split('\n').slice(Math.max(0, e.line - 3), e.line + 1).join('\n')}`);
  }
  const { integers } = syntaxOf(dialect), before = shape(ast, integers), after = shape(again, integers);
  if (before !== after) return suite.check(label, false, firstDifference(before, after, text));
  const second = print(again, options);
  return suite.check(label, second === text, `not stable:\n${lineDifference(text, second)}`);
}

function firstDifference(a, b, text) {
  let i = 0;
  while (a[i] === b[i]) i++;
  return `another tree\n  ${a.slice(Math.max(0, i - 80), i + 60)}\n  ${b.slice(Math.max(0, i - 80), i + 60)}\n${text.slice(0, 600)}`;
}

function lineDifference(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  const i = x.findIndex((l, k) => l !== y[k]);
  return `${x.slice(Math.max(0, i - 2), i + 3).join('\n')}\n--- then\n${y.slice(Math.max(0, i - 2), i + 3).join('\n')}`;
}

// ---- any tree, any width, any dialect ----
for (let seed = 1; seed <= 400; seed++) {
  const dialect = DIALECTS[seed % DIALECTS.length], width = WIDTHS[seed % WIDTHS.length];
  if (suite.failures.length > 5) break;
  roundTrip(`random tree ${seed} (${dialect}, ${width})`, randomTree(seed, { dialect }), { dialect, width });
}
for (let seed = 1; seed <= 60; seed++) {
  const luau = seed % 2 === 0, dialect = luau ? 'luau' : 'lua54';
  roundTrip(`random program ${seed}`, parse(randomProgram(seed, { size: 40, luau })), { dialect, width: WIDTHS[seed % 4] });
}

// ---- everything on one line ----
for (let seed = 1; seed <= 140; seed++) {
  const dialect = DIALECTS[seed % DIALECTS.length], options = { dialect, oneLine: true }, ast = randomTree(seed, { dialect });
  roundTrip(`random tree ${seed} on one line (${dialect})`, ast, options);
  suite.check(`lines of tree ${seed}`, !/[\r\n]/.test(print(ast, options)), print(ast, options).slice(0, 300));
}
{
  const ast = parse('local text = [[\n--[=[ one\n  two\n  three\n  four ]=]\n]] f() -- text\n;(g or h)(1, - -g, 5 .. "")');
  ast.main.body.splice(1, 0, { t: 'comment', s: 'gone' });
  const text = print(ast, { dialect: 'luau', oneLine: true });
  suite.check('one line', text === String.raw`local text = "--[=[ one\n  two\n  three\n  four ]=]\n" f ( ) ; ( g or h ) ( 1 , - ( - g ) , 5 .. "" )`, text);
}

// ---- numbers ----
{
  // integers of 64 bits, of which v is only the nearest double
  const end = 2n ** 63n, integers = [end - 1n, end - 2n, -end, 1n - end, 511n - end, 1025n - end, 2n ** 53n + 1n, -1n - 2n ** 53n, 10n ** 18n + 1n];
  for (const bits of [false, true]) {
    const texts = integers.map(n => numberText({ t: 'num', v: Number(n), ...(n === -end ? {} : { i64: String(n) }) }, syntaxOf('lua54'), bits).text);
    const got = new Runtime('lua54').load(`return ${texts.join()}`)(), isRight = (v, n) => typeof v !== 'object' && BigInt(v) === n;
    suite.check(`integers of 64 bits${bits ? ' as masks' : ''}`, got.every((v, i) => isRight(v, integers[i])), texts.join(' '));
  }
}
{
  const next = generator(77), bits = new DataView(new ArrayBuffer(8));
  const samples = [0, 1, -1, 0.1, 1 / 3, 2 / 3, -1 / 3, 255, 256, 65535, 1e5, 1e15, 1e21, 1e100, 2 ** 53, 2 ** 63, 2 ** 64, 5e-324, 1.7976931348623157e308,
    Math.PI, 0.5, 1e-7, 100 / 255, 9e9, 123456789012, 4294967295, 0xdeadbeef];
  for (let i = 0; i < 2000; i++) {
    bits.setUint32(0, next() * 2 ** 32);
    bits.setUint32(4, next() * 2 ** 32);
    samples.push(bits.getFloat64(0), Math.fround(next() * 1000), Math.round(next() * 1e6) / 1000, Math.floor(next() * 2 ** 40));
  }
  for (const dialect of ['luau', 'lua51', 'lua54']) {
    const syntax = syntaxOf(dialect);
    const values = samples.filter(v => Number.isFinite(v));
    for (const mask of [false, true]) {
      const [s] = parse(`return ${values.map(v => numberText({ t: 'num', v }, syntax, mask).text).join()}`, { dialect }).main.body;
      const wrong = values.filter((v, i) => {
        const e = s.r[i];
        return !Object.is(e.t === 'bin' ? e.l.v / e.r.v : e.v, v) || (dialect === 'lua54' && Number.isInteger(v) && Math.abs(v) < 2 ** 63 && e.fl);
      });
      suite.check(`numbers of ${dialect}${mask ? ' as masks' : ''}`, !wrong.length, wrong.slice(0, 5).map(String).join(' '));
    }
  }
}

const literal = (text, dialect = 'luau') => {
  const [s] = parse(`return ${text}`, { dialect }).main.body;
  return numberText(s.r[0], syntaxOf(dialect), false).text;
};
for (const [text, luau, lua54 = luau] of [
  ['100000', '100000'], ['1e5', '100000', '100000.0'], ['1.0', '1', '1.0'], ['9e9', '9e9', '9000000000.0'], ['0xFF', '255'], ['1e300', '1e300'],
  ['0.30000000000000004', '0.30000000000000004'], ['0.3333333333333333', '1 / 3'], ['0.06666666666666667', '1 / 15'], ['0.39215686274509803', '100 / 255'],
  ['1e999', 'math.huge'], ['12345678901234567890', '12345678901234567168', '1.2345678901234567e19'],
]) {
  suite.check(`number ${text}`, literal(text) === luau, literal(text));
  suite.check(`number ${text} in 5.4`, literal(text, 'lua54') === lua54, literal(text, 'lua54'));
}

// ---- const ----
{
  const source = 'const a: number, b = 1, f()\nconst function g()\n\treturn a\nend\nlocal c = g()\n', { main } = parse(source, { dialect: 'luau' });
  const printed = dialect => print({ main }, { dialect }).replace(/\n+/g, '\n');
  suite.check('const in Luau', printed('luau') === source, printed('luau'));
  suite.check('const elsewhere', printed('lua54').startsWith('local a <const>: number, b <const> = 1, f()\nlocal function g()'), printed('lua54'));
  suite.check('const without attributes', printed('lua51').startsWith('local a: number, b = 1, f()'), printed('lua51'));
  let message = '';
  try { parse('const a, b', { dialect: 'luau' }); } catch (e) { message = e.message; }
  suite.check('const without a value', message.includes('a const variable needs a value'), message);
}

// ---- strings ----
{
  const next = generator(5), pieces = ['\0', '\n', '\r', '\t', '"', "'", '\\', '`', '{', ']]', '[[', '1', 'x', ' ', '\x7f', '\x80', '\xff', '\xc3\xa9', '\xe2\x80\x8b', '\xf0\x9f\x94\xa5',
    '\xef\xbb\xbf', '\xc2\xa0', '\xe2\x80\x8d', '\x1b', 'local x = 1\n', '  y()\n', 'end\n'];
  for (const dialect of DIALECTS) {
    const values = Array.from({ length: 1000 }, () => {
      let s = '';
      for (let k = Math.floor(next() * 14); k >= 0; k--) s += pieces[Math.floor(next() * pieces.length)];
      return s;
    });
    const texts = values.map(s => stringText(s, syntaxOf(dialect))), [s] = parse(`return ${texts.join()}`, { dialect }).main.body;
    const wrong = values.findIndex((v, i) => s.r[i].v !== v);
    suite.check(`strings of ${dialect}`, wrong < 0, `${JSON.stringify(values[wrong])} -> ${texts[wrong]}`);
  }
}
const utf8 = s => Buffer.from(s, 'utf8').toString('latin1');
for (const [value, text] of [
  ['plain', '"plain"'],
  ['say "hi"', "'say \"hi\"'"],
  ['it\'s "both"', '\'it\\\'s "both"\''],
  ['a\nb\t\\', '"a\\nb\\t\\\\"'],
  ['\x001', '"\\0001"'],
  [utf8('zażółć 🔥 日本'), utf8('"zażółć 🔥 日本"')],
  [utf8('zero\u200bwidth'), '"zero\\u{200B}width"'],
  ['\xff\xfe', '"\\255\\254"'],
  ['<font color="rgb(255, 0, 0)">x</font>', '\'<font color="rgb(255, 0, 0)">x</font>\''],
]) suite.check(`string ${JSON.stringify(value)}`, qstr(value) === text, qstr(value));
for (const [value, text] of [
  ['print(1)', '"print(1)"'],
  ['local a = 1\nprint(a)\n', '[[\nlocal a = 1\nprint(a)\n]]'],
  ['\nlocal a = [[x]]\nprint(a)\n', '[=[\n\nlocal a = [[x]]\nprint(a)\n]=]'],
  ['print(1)\r\n', '"print(1)\\r\\n"'],
]) {
  const printed = print({ main: { body: [{ t: 'return', r: [{ t: 'str', v: value, isScript: true }] }] } }, { dialect: 'luau' }).trim();
  suite.check(`script ${JSON.stringify(value)}`, printed === `return ${text}` && parse(printed).main.body[0].r[0].v === value, printed);
}

// ---- layout ----
// Each case is printed at 60 columns and must come back as it is
const LAYOUTS = require('./printer/layouts');
for (const [label, text, options = {}] of LAYOUTS) {
  const settings = { dialect: 'luau', width: 60, ...options };
  const got = print(parse(text, { dialect: settings.dialect, casts: true }), settings);
  suite.check(label, got === text, `\n${got}--- expected\n${text}`);
}

suite.test('a call deep inside of many blocks stays on one line', () => {
  const text = print(parse(`${'if a then '.repeat(30)}first(second, "third", 4)${' end'.repeat(30)}`, {}), {});
  if (!/^\t{30}first\(second, "third", 4\)$/m.test(text)) throw new Error(text.split('\n').slice(28, 36).join('\n'));
});
suite.finish();
