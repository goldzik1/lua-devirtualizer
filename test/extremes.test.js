'use strict';
// Every built-in function of the loader and of the mock hosts, every operator and every value of the engine meets arguments it was not made for:
// infinity, NaN, numbers that no integer can hold, too few of them, other types. What has to come out is up to other tests. Here only errors of
// JavaScript count, and calls that never end: those are mistakes of ours, whatever the script did.
const { Suite } = require('./harness');
const RT = require('../lib/rt/runtime');
const { LuaTable, LuaFloat, Int64, LuaError, LuaBuffer, Ctor } = RT;
const { createHost } = require('../lib/verify/hosts');
const exec = require('../lib/verify/exec');
const TYPES = require('../lib/verify/roblox/types');
const ENG = require('../lib/vm/engine');

const suite = new Suite('extremes');
const HOSTS = ['roblox', 'lua51', 'luajit', 'lua53', 'lua54', 'fivem'];
const FORMATS = ['%d', '%5.2d', '%#x', '%c', '%s', '%q', '%.3f', '%a', '%*', 'i8', 'I4', 'i16', 'j', 'n', 's1'];
const TAKES_FORMAT = /^string\.(format|pack|unpack|packsize)$/;
// these end the script, wait or write
const SKIP = /^(os\.exit|coroutine\.yield|wait|delay|spawn|task\.|require|print|warn|io\.|Wait|Citizen|CreateThread|SetTimeout)/;

function* builtins(lib, Table, prefix = '') {
  for (const k of lib.keys()) {
    const v = lib.get(k), name = prefix + String(k);
    if (typeof v === 'function') {
      if (!SKIP.test(name)) yield [name, v];
    } else if (v instanceof Table && !prefix && !/^(_G|_ENV|package|shared)$/.test(name)) yield* builtins(v, Table, `${name}.`);
  }
}
const pairs = (list, others) => list.flatMap(a => others.map(b => [a, b]));

// ---- the runtime of the loader and the evaluator ------------------------------------------------------------------------------------------------

const TABLE = () => LuaTable.from([3, 1, 2]), BUFFER = () => new LuaBuffer(8); // a new one for every call, because the function may change it

function show(v) {
  if (v === TABLE) return '{ 3, 1, 2 }';
  if (v === BUFFER) return 'a buffer';
  if (v instanceof LuaFloat) return `${v.v} as a float`;
  if (v instanceof Int64) return `${v.v}LL`;
  if (v instanceof Ctor) return `${v.name}(${v.a.map(show).join(', ')})`;
  return typeof v === 'string' ? JSON.stringify(v) : String(v);
}

/** Fails with the first list of arguments that f cannot stand. */
function attempt(label, lists, f) {
  suite.test(label, () => {
    const started = Date.now();
    for (const args of lists) {
      let problem = null;
      try { f(...args.map(v => (typeof v === 'function' ? v() : v))); } catch (e) { if (!(e instanceof LuaError)) problem = `${e.name}: ${e.message}`; }
      if (Date.now() - started > 5000) problem = 'takes too long';
      if (problem) throw new Error(`${problem}, arguments ${args.map(show).join(', ')}`);
    }
  });
}

for (const host of HOSTS) {
  const rt = new RT.Runtime(host), { R } = rt, { floats, jit } = R.style;
  rt.output = () => {};
  const own = floats ? [new LuaFloat(1e300), 9223372036854775807n] : jit ? [new Int64(1n, false), new Int64(5n, true)] : [];
  const values = [Infinity, -Infinity, NaN, 1.5, -1, 2 ** 31, 2 ** 63, 1e300, 'x', '1e400', undefined, true, TABLE, BUFFER, ...own];
  const seconds = [Infinity, NaN, 2 ** 63, 1, 'x', ...own];
  const listsWith = first => first.flatMap(a => [[a], ...seconds.flatMap(b => [[a, b], [a, b, Infinity], [a, b, b]])]);
  const lists = [[], ...listsWith(values)], formats = listsWith(FORMATS);
  for (const [name, f] of builtins(rt.env, LuaTable)) {
    rt.limit({ steps: 1e7 });
    attempt(`${host} ${name}`, TAKES_FORMAT.test(name) ? [...lists, ...formats] : lists, f);
    rt.limit();
  }
  const move = rt.env.get('table').get('move');
  if (move) attempt(`${host} table.move`, pairs([Infinity, -Infinity, NaN, 1], [Infinity, NaN, 2]).flatMap(p => [[TABLE, ...p, 1], [TABLE, ...p, Infinity]]), move);
  const binary = ['add', 'sub', 'mul', 'div', 'mod', 'pow', 'concat', 'eq', 'lt', 'le'];
  if (floats) binary.push('idiv', 'band', 'bor', 'bxor', 'shl', 'shr');
  if (R.style.luau) binary.push('idiv');
  for (const op of binary) attempt(`${host} ${op}`, pairs([...values, -(2 ** 63), 0], values), R[op]);
  for (const op of ['unm', 'len', ...(floats ? ['bnot'] : [])]) attempt(`${host} ${op}`, values.map(a => [a]), R[op]);
}

// ---- the mock hosts -----------------------------------------------------------------------------------------------------------------------------

/** One script tries all `calls`, each with all pairs of arguments. An error of JavaScript ends it, and the next one goes on behind that call. */
function inMock(host, calls, first, second) {
  const problems = new Map();
  for (let from = 1; from <= calls.length;) {
    const h = createHost(host, { steps: 1e8, plain: true }), at = new exec.LuaTable();
    h.G.set('AT', at);
    const script = `
      local at, pcall, first, second = AT, pcall, { ${first.join(', ')} }, { ${second.join(', ')} }
      local calls = { ${calls.map(c => `function(...) return ${c} end`).join(',\n')} }
      for n = ${from}, ${calls.length} do
        local f = calls[n]
        at[1], at[2], at[3] = n, 0, 0
        pcall(f)
        for i = 1, ${first.length} do
          at[2], at[3] = i, 0
          pcall(f, first[i])
          for j = 1, ${second.length} do
            at[3] = j
            pcall(f, first[i], second[j])
            pcall(f, first[i], second[j], 1/0)
          end
        end
      end
      at[1] = ${calls.length + 1}`;
    let problem = 'the script ended here';
    try { h.run(h.compile(script, 'Script')); } catch (e) { problem = `${e.name}: ${e.message}`; }
    const [n = 1, i = 0, j = 0] = [1, 2, 3].map(k => at.get(k));
    if (n <= calls.length) problems.set(calls[n - 1], `${problem}, arguments ${[...first.slice(i - 1, i), ...second.slice(j - 1, j)].join(', ')}`);
    from = n + 1;
  }
  for (const c of calls) suite.check(`mock ${host} ${c}`, !problems.has(c), problems.get(c));
}

for (const host of HOSTS) {
  const own = /lua5[34]|fivem/.test(host) ? ['math.maxinteger'] : host === 'luajit' ? ['1LL', '5ULL'] : [];
  const values = ['1/0', '-1/0', '0/0', '1.5', '2^63', '1e300', '"x"', 'nil', 'true', '{ 3, 1, 2 }', ...own], seconds = ['1/0', '0/0', '2^63', '1', '"x"', ...own];
  const names = [...builtins(createHost(host, { plain: true }).G, exec.LuaTable)].map(([name]) => name);
  const operators = ['+', '-', '*', '/', '%', '^', '..', '==', '<', '<=', ...(host === 'roblox' || own.includes('math.maxinteger') ? ['//'] : []),
    ...(own.includes('math.maxinteger') ? ['&', '|', '~', '<<', '>>'] : [])];
  inMock(host, [...names.map(n => `${n}(...)`), ...operators.map(op => `(function(a, b) return a ${op} b end)(...)`)], values, seconds);
  inMock(host, names.filter(n => TAKES_FORMAT.test(n)).map(n => `${n}(...)`), FORMATS.map(f => `"${f}"`), seconds);
}

const VALUES = {
  Vector2: '1, 2', CFrame: '1, 2, 3', Color3: '1, 0.5, 0', UDim: '1, 2', UDim2: '1, 2, 3, 4', Rect: '1, 2, 3, 4', BrickColor: '"White"', NumberRange: '1, 2',
  NumberSequence: '1', TweenInfo: '1', Random: '5', Ray: 'Vector3.new(0, 0, 0), Vector3.new(0, 1, 0)', Region3: 'Vector3.new(0, 0, 0), Vector3.new(1, 1, 1)',
};
const ODD = ['Vector3.new(0/0, 1/0, 0)', 'Vector2.new(0/0, 1/0)', 'UDim2.new(0/0, 1/0, 0, 0)', 'CFrame.new(0/0, 1/0, 0)', 'Color3.new(0/0, 1/0, 0)'];
const methodsOf = name => Object.keys(TYPES[name].methods || {}), engine = createHost('roblox', { plain: true }).G;
inMock('roblox', Object.entries(VALUES).flatMap(([name, args]) => [
  ...methodsOf(name).map(k => `${name}.new(${args}):${k}(...)`),
  ...['+', '-', '*', '/', '//', '%', '^', '..', '==', '<'].flatMap(op => [`${name}.new(${args}) ${op} (...)`, `(...) ${op} ${name}.new(${args})`]),
  ...[...builtins(engine.get(name), exec.LuaTable, `${name}.`)].map(([k]) => `tostring(${k}(...))`),
]), ['1/0', '0/0', '2^63', '"x"', 'nil', '{}', ...ODD], ['1/0', '0/0', '1', ODD[0], ODD[4]]);

const CURVES = ['', 'path:SetControlPoints({})', 'path:SetControlPoints({ Path2DControlPoint.new(UDim2.new(0, 0/0, 0, 1/0)), Path2DControlPoint.new() })'];
const makePath = points => `(function()
  local frame, path = Instance.new("Frame"), Instance.new("Path2D")
  frame.Size, path.Parent = UDim2.fromOffset(100, 100), frame
  ${points}
  return path
end)()`;
const QUERIES = ['GetPositionOnCurve', 'GetTangentOnCurve', 'GetPositionOnCurveArcLength', 'GetTangentOnCurveArcLength'];
inMock('roblox', CURVES.flatMap(c => [...QUERIES, 'GetLength', 'GetControlPoint'].map(k => `${makePath(c)}:${k}(...)`)), ['1/0', '0/0', '0.5', '"x"', 'nil'], ['1']);

// ---- the engine model of the evaluator ----------------------------------------------------------------------------------------------------------

const PLAIN = [undefined, true, 0, 1.5, Infinity, NaN, 1e300, 'x', '5'];
const NAMES = ['Path2DControlPoint.new', 'Vector3.new', 'Vector2.new', 'Color3.new', 'Color3.fromRGB', 'UDim2.new', 'UDim2.fromOffset', 'UDim2.fromScale', 'UDim.new',
  'Rect.new', 'vector.create', 'BrickColor.new', 'TweenInfo.new'];
const FIELDS = ['X', 'Y', 'Z', 'Width', 'Height', 'Min', 'Max', 'Magnitude', 'Unit', 'Scale', 'Offset', 'Position', 'LeftTangent', 'R', 1, undefined];
const simple = NAMES.flatMap(name => [new Ctor(name, []), ...PLAIN.map(v => new Ctor(name, [v, v, v, v]))]), some = n => simple.filter((_, i) => i % n === 0);
const made = [...simple, ...pairs(NAMES, some(7)).flatMap(([name, v]) => [new Ctor(name, [v]), new Ctor(name, [v, v]), new Ctor(name, [1, v])])];
const points = made.filter(v => v.name === 'Path2DControlPoint.new');

attempt('engine: fields', pairs(made, FIELDS), ENG.field);
for (const op of ['+', '-', '*', '/', '//', '%']) {
  const odd = [...PLAIN, ...some(9)];
  attempt(`engine: ${op}`, [...pairs(made, odd), ...pairs(odd, made)], (a, b) => ENG.arithmetic(op, a, b));
}
attempt('engine: length of a curve', points.map(v => [v]), v => ENG.pathLength([v, v], undefined));
for (const m of QUERIES) attempt(`engine: ${m}`, pairs(points, [0.5, NaN, Infinity]), (v, t) => ENG.curve(m, [v, v], undefined, t));
for (const m of ['NextNumber', 'NextInteger']) attempt(`engine: ${m}`, [[], ...PLAIN.map(v => [v]), ...pairs(PLAIN, PLAIN)], (...a) => ENG.Rng.seed(5)[m](...a));
attempt('engine: Random.new', PLAIN.map(v => [v]), v => ENG.Rng.seed(v));

suite.finish(40);
