'use strict';
// What a script can get out of the mock hosts: values and errors of Lua, never an object or an error of JavaScript.
//
// A walk starts at the globals of a host and goes on with whatever it finds there: members, metatables, results of functions, what handlers and
// callbacks are given. It asks every kind of thing for the names JavaScript's objects have by themselves, as a script does, and passes these names
// to every function. What a function wants instead is in its errors: "invalid argument #2 to 'Lerp' (CFrame expected, got string)".
//
// One of the names is on no object, but whoever looks for it in an ordinary object is reported. That finds the lookups that go well by luck.
const fs = require('fs');
const path = require('path');
const { createHost, KINDS } = require('../lib/verify/hosts');
const E = require('../lib/verify/exec');
const RT = require('../lib/rt/runtime');
const { Suite } = require('./harness');

const suite = new Suite('leaks');
const HOSTS = path.join(__dirname, '..', 'lib', 'verify');

// ---- names ----

const SPY = 'lookedUp';
const NAMES = [...new Set([Object.prototype, Function.prototype].flatMap(Object.getOwnPropertyNames)), 'prototype', SPY];
const ARGUMENTS = [SPY, '__proto__', 'constructor'];

/** Where our code is in a stack, innermost first. */
const placesIn = stack => String(stack).split('\n').flatMap(l => {
  const [, file, line] = /[\\/]lib[\\/](.*?):(\d+):\d+\)?$/.exec(l) || [];
  return file ? [`lib/${file.replace(/\\/g, '/')}:${line}`] : [];
});

const lookups = new Map(); // place in lib -> what the script did
let now = () => '';
const report = () => {
  const [place] = placesIn(new Error().stack);
  if (place && !lookups.has(place)) lookups.set(place, now());
};
Object.defineProperty(Object.prototype, SPY, { configurable: true, get: report, set: report });

// ---- values ----

const OBJECTS = [E.LuaTable, E.LuaBuffer, E.LuaThread, E.LuaVector, E.LuaUserdata, E.HostObject];

/** nil, a boolean, a number, an integer of 64 bits, a string of bytes, an object of exec.js or a function that is made for Lua. */
function isLua(v) {
  switch (typeof v) {
    case 'undefined': case 'boolean': case 'number': case 'bigint': return true;
    case 'string': return !/[^\x00-\xff]/.test(v);
    case 'function': return Object.hasOwn(v, 'lname') || Object.hasOwn(v, 'node');
    case 'object': return OBJECTS.some(C => v instanceof C);
  }
  return false;
}

/** Texts JavaScript makes of its own values. */
const FOREIGN = /\[native code\]|\[object [A-Z]\w*\]|\bundefined\b|\bNaN?\b|Infinit|\de-\d\b|Invalid Date|\bfunction\*? ?[\w$]*\([\w$, .]*\) ?\{|\) => /;
/** NaN and Infinity are in JSON as well, and Lua has an error about NaN. */
const isForeign = text => FOREIGN.test(text) && !/^(?:NaN|Infinity)$|table index is NaN$/.test(text);

const show = v => (typeof v === 'string' ? JSON.stringify(v) : typeof v === 'object' || typeof v === 'function' ? `<${E.tname(v)}>` : String(v));

// ---- what a script does ----

const OPERATORS = `
  function(o, k) return o .. k, k .. o end, function(o, k) return o == k, k == o end, function(o, k) return o < k end, function(o, k) return o + k end,
  function(o) return o + o end, function(o) return o - o end, function(o) return o * o, 2 * o, o * 2 end, function(o) return -o end,
  function(o, k) return o(k) end, function(o, k) return o[k](k) end, function(o) return #o end, function(o) for a, b in o do return a, b end end,`;

/** Functions that do everything a script can do with a thing and a name. */
const uses = name => `return {${name === SPY ? OPERATORS : ''}
  function(o) return o.${name} end, function(o, k) return o[k] end,
  function(o) return o:${name}() end, function(o, k) return o:${name}(k, 1) end, function(o, k) return o.${name}(k) end,
  function(o, k) o.${name} = k end, function(o, k) o[k] = 1 end, function(o) return o.${name} end,
}`;

/** Things of Roblox that only do something together, for the walk to begin with. */
const SCENE = `
  local gui = Instance.new("ScreenGui")
  local frame = Instance.new("Frame", gui)
  for _, class in { "UIListLayout", "UIPadding", "UIScale", "UISizeConstraint", "UIAspectRatioConstraint", "TextLabel", "TextButton", "Path2D" } do
    Instance.new(class, frame)
  end
  frame.Path2D:SetControlPoints({ Path2DControlPoint.new(UDim2.new(0, 0, 0, 0)), Path2DControlPoint.new(UDim2.new(1, 0, 1, 0)) })
  local tween = game:GetService("TweenService"):Create(frame, TweenInfo.new(1), { Position = UDim2.new() })
  local json = game:GetService("HttpService"):JSONDecode('{ "__proto__": { "constructor": [1] }, "toString": null }')
  return loadstring(game:HttpGet("https://example.com/library"))(), tween, json, gui, table.unpack(gui:GetDescendants())`;

/** What the text of a script says about things it asks its host for (lib/verify/hints.js): it takes the names for types and values of them. */
const HINTS = {
  numbers: [0, 1], strings: NAMES, probed: new Set(['valueOf']), parents: new Set(['constructor']), kinds: new Map([[SPY, SPY], ['constructor', 'toString']]),
  wishes: new Map([...ARGUMENTS, 'print'].map(name => [name, [{ type: SPY }, { type: 'constructor' }, { value: '__proto__' }, { like: SPY }]])),
};

/** The code of all hosts, or of the one in a folder. */
const code = folder => fs.readdirSync(folder, { withFileTypes: true }).map(f => {
  const name = path.join(folder, f.name);
  return f.isDirectory() ? code(name) : name.endsWith('.js') ? fs.readFileSync(name, 'utf8') : '';
}).join('\n');

/** Words of the Roblox host's code: every name of a member or class it knows is one of them. */
const WORDS = [...new Set(code(path.join(HOSTS, 'roblox')).match(/\b[A-Za-z_]\w*/g))].filter(w => !FOREIGN.test(w));

const LAST = /^(?:destroy|remove|clearallchildren)$/i; // methods that leave little to look at
const classes = new Set(); // of the host objects that were met

class Walk {
  constructor(kind, world) {
    this.host = createHost(kind, { world, hints: HINTS, maxEvents: Infinity, maxThreads: Infinity, waits: 2 });
    this.problems = new Map(); // text -> what the script did
    this.met = new Set(); // things and kinds of things
    this.samples = new Map(); // name of a type -> value
    this.queue = [];
    this.calls = new Map(); // function -> arguments it took
    this.instances = [];
    this.last = [];
  }

  problem(text) {
    if (!this.problems.has(text)) this.problems.set(text, now());
  }

  isFine(v) {
    if (!isLua(v)) this.problem(`a value of JavaScript, ${typeof v === 'function' ? `function ${v.name}` : Object.prototype.toString.call(v)}`);
    else if (typeof v === 'string' && isForeign(v)) this.problem(`a text of JavaScript, ${v.slice(0, 100)}`);
    else return true;
    return false;
  }

  /** Calls a function in a thread of its own. Returns its results, null after an error, whose text is in this.error then. */
  attempt(f, args, what) {
    now = () => `${what}(${args.map(show).join(', ')})`;
    this.error = '';
    try {
      const { ok, vals } = E.resume(new E.LuaThread(f), args, true);
      if (!Array.isArray(vals)) this.problem('the results are no list');
      else if (ok) return vals;
      else if (this.isFine(vals[0])) this.error = String(vals[0]);
    } catch (e) {
      if (e instanceof E.Stop) throw e;
      this.problem(`${e.name}, ${e.message.split('\n')[0].slice(0, 100)} (${placesIn(e.stack).slice(0, 2).join(' < ')})`);
    }
    return null;
  }

  /** The script got a value. Each kind of thing is looked at once. */
  meet(v, what, depth) {
    if (!this.isFine(v) || v === undefined || depth > 5) return;
    const type = E.tname(v), isHost = v instanceof E.HostObject;
    const kind = isHost ? `${v.constructor.name} ${type} ${v.className} ${v.unsure}` : typeof v === 'function' || v instanceof E.LuaTable ? `${type} ${what}` : type;
    if (this.met.has(kind) || this.met.has(v)) return;
    this.met.add(kind).add(v);
    if (isHost) classes.add(v.constructor.name);
    if (!this.samples.has(type)) this.samples.set(type, v);
    this.queue.push({ v, what, depth });
  }

  /** An argument of the wanted type. */
  argument(type, name) {
    switch (type) {
      case 'number': return 1;
      case 'table': {
        const t = E.LuaTable.from([name]);
        t.set(name, name);
        return t;
      }
      case 'function': return this.callback;
      case 'thread': return new E.LuaThread(this.callback);
      case 'buffer': return new E.LuaBuffer(8);
    }
    return this.samples.get(type);
  }

  /** Something of which the host only knows that the script takes it for a value of this type. */
  claim(type) { return this.host.unknown('claim', type); }

  /** Calls a function with names in every place, then with other things. */
  call(f, self, what, depth) {
    const go = args => {
      // functions that may suspend their thread need a function of Lua around them
      const results = f.gen ? this.attempt(this.caller, [f, ...args], what) : this.attempt(f, args, what);
      if (!results) return false;
      results.forEach((v, i) => this.meet(v, `${what}()${i ? i + 1 : ''}`, depth + 1));
      if (!f.gen) this.calls.set(f, args);
      return true;
    };
    const { missing } = this.host, { size } = missing;
    go(self);
    if (self.length) go([this.claim(E.tname(self[0])), ...self]);
    if (missing.size > size && this.met.has('a guess')) return; // the host answers everything it does not know the same way
    if (missing.size > size) this.met.add('a guess');
    for (const name of ARGUMENTS) {
      const args = [...self, name, name, name, name];
      const at = (i, v) => [...args.slice(0, i), v, ...args.slice(i + 1)];
      while (!go(args)) {
        const [, n, type] = /argument #(\d+).*\((\w+)(?: or \w+)* expected/.exec(this.error) || [];
        const wanted = this.argument(type, name);
        if (wanted === undefined || args[n - 1] !== name) break;
        go(at(n - 1, this.claim(type)));
        args[n - 1] = wanted;
      }
      if (name === SPY) for (let i = self.length; i < args.length; i++) for (const v of this.others.slice(0, 2)) go(at(i, v));
    }
    go([]);
    for (const v of this.others) for (const args of [[v], [v, v], [v, v, v]]) go([...self, ...args]);
  }

  // ---- the walk ----

  member(v, k, what, depth, canEnd) {
    const got = this.attempt(this.read, [v, k], what);
    if (!got) return;
    const [x] = got;
    if (typeof x !== 'function') this.meet(x, what, depth + 1);
    else if (canEnd && LAST.test(k)) this.last.push(x);
    else this.call(x, [v], what, depth);
    if (E.tname(x) === 'RBXScriptSignal') this.attempt(this.connect, [x, this.callback], what);
    if (this.host.kind === 'roblox') {
      const [folder] = this.others;
      folder.name = k;
      if ((this.attempt(this.read, [v, folder], what) || [])[0] !== undefined) this.problem('an object is as good as the text it is called');
      folder.name = SPY;
    }
    for (const y of [undefined, SPY, '__proto__', x, this.others[1]]) this.attempt(this.write, [v, k, y], `${what} = `);
  }

  visit({ v, what, depth }) {
    const meta = E.metaOf(v), isTable = v instanceof E.LuaTable;
    if (typeof v === 'function') {
      this.call(v, [], what, depth);
    } else if (isTable) {
      for (const k of v.keys()) this.meet(v.get(k), `${what}.${typeof k === 'string' ? k : show(k)}`, depth + 1);
    } else if (v.info) {
      this.instances.push(v);
      for (const [k, { owner }] of v.info.members) {
        if (!this.met.has(`${owner}.${k}`)) this.member(v, k, `${owner}.${k}`, depth, true);
        this.met.add(`${owner}.${k}`);
      }
    } else if (v instanceof E.LuaVector || (v instanceof E.HostObject && !v.members)) {
      for (const k of WORDS) this.member(v, k, `${E.tname(v)}.${k}`, depth);
    }
    if (meta) this.meet(meta, `metatable of ${what}`, depth + 1);
    // functions, texts and tables without a metatable are all alike
    const kind = `uses of ${typeof v}`;
    if (this.met.has(kind) && (typeof v !== 'object' || (isTable && !meta))) return;
    this.met.add(kind);
    for (const [name, functions] of this.uses) {
      for (const f of functions) (this.attempt(f, [v, name], `use of ${name} in ${what}`) || []).forEach(x => this.meet(x, `${what}.${name}`, depth + 1));
    }
    for (const f of this.uses.get(SPY)) for (const args of [[v, this.claim(E.tname(v))], [this.claim(E.tname(v)), v]]) this.attempt(f, args, `operator on ${what}`);
    for (const k of this.others) {
      this.attempt(this.read, [v, k], `${what}[k]`);
      this.attempt(this.write, [v, k, 1], `${what}[k] = `);
    }
    for (const k of ['tostring', 'print']) this.attempt(this.host.G.get(k), [v], k);
  }

  start() {
    const { host } = this, { G } = host, isRoblox = host.kind === 'roblox';
    const lua = text => E.call(host.compile(text));
    G.set('see', E.native('see', (...a) => {
      a.forEach(v => this.meet(v, `argument of ${host.context() || 'a callback'}`, 3));
      return [];
    }));
    [this.callback] = lua(`local n, see = 0, see return function(...) n = n + 1 see(...) if n % 3 ~= 0 then return "${SPY}", "${SPY}" end end`);
    [this.caller] = lua('local see = see return function(f, ...) see(f(...)) end');
    [this.connect] = lua('return function(signal, f) signal:Connect(f) end');
    G.set('see', undefined);
    this.read = E.native('read', (o, k) => [E.idx(o, k)]);
    this.write = E.native('write', (o, k, v) => {
      E.set(o, k, v);
      return [];
    });
    this.uses = new Map(NAMES.map(name => [name, lua(uses(name))[0].a.slice(1)]));
    const engine = isRoblox ? lua(`local f = Instance.new("Folder") f.Name = "${SPY}" return f, Enum.KeyCode.A, Drawing.new("${SPY}")`) : [undefined];
    this.others = [engine[0], host.unknown('something'), ...engine.slice(1), undefined, 1, 0 / 0, 1 / 0, 1e-7, -1, 1e300, true,
      this.argument('table', SPY), this.callback, E.vector(0, 0, 0)];

    for (const v of ['text', host.env, G, host.gameEnv]) this.meet(v, v === host.env ? '_ENV' : 'globals', 0);
    if (!isRoblox) return;
    lua(SCENE).forEach(v => this.meet(v, 'scene', 0));
    for (const f of ['game.GetService(game, ...)', 'Instance.new(...)']) {
      const [make] = lua(`return function(...) return ${f} end`);
      for (const k of WORDS) (this.attempt(make, [k], f) || []).forEach(v => this.meet(v, k, 1));
    }
  }

  walk() {
    this.start();
    while (this.queue.length) this.visit(this.queue.shift());
    for (const c of this.host.connections) {
      now = () => c.label;
      c.fire(1);
    }
    const again = () => {
      for (const v of this.instances) for (const k of v.info.members.keys()) this.attempt(this.read, [v, k], `${v.className}.${k} once more`);
      for (const [f, args] of this.calls) this.attempt(f, args, `${f.lname} once more`);
    };
    again();
    for (const f of this.last) for (const v of this.instances) this.attempt(f, [v], `${v.className}:${f.lname}`);
    again();
  }

  run() {
    const { host } = this;
    host.run(E.native('walk', () => {
      this.walk();
      return [];
    }));
    now = () => 'threads, handlers and callbacks';
    host.drive(2);
    for (const { kind, name, args } of host.events) if (args.some(isForeign)) this.problem(`a text of JavaScript in the trace, ${kind} ${name} ${args}`);
    if (host.stopped) this.problem(`the end of the run, ${host.stopped}`);
    return [...this.problems].map(([text, what]) => `\n    ${text}: ${what}`).join('');
  }
}

for (const kind of KINDS.filter(k => k !== 'lua')) { // another name of luajit
  for (const world of [0, 1]) {
    const label = `${kind} in world ${world}`;
    suite.test(label, () => {
      const problems = new Walk(kind, world).run();
      suite.check(label, problems === '', problems);
    });
  }
}

// ---- the runtime that executes the loader of a protected script ----

/** Calls every function of lib/rt with names and with odd things, and does with its values what a script can do. */
function runtime(profile) {
  const rt = new RT.Runtime(profile), problems = new Map(), functions = new Map();
  const problem = text => { if (!problems.has(text)) problems.set(text, now()); };
  const look = v => {
    const isObject = typeof v === 'object' && v !== null && (Object.getPrototypeOf(v) !== Object.prototype || Object.hasOwn(v, 'meta')); // { meta }: newproxy
    const isFunction = typeof v === 'function' && !/\[native code\]/.test(Function.prototype.toString.call(v));
    if (!isObject && !isFunction && (typeof v === 'object' || !isLua(v)) && typeof v !== 'bigint') problem(`a value of JavaScript, ${Object.prototype.toString.call(v)}`);
    else if (typeof v === 'string' && isForeign(v)) problem(`a text of JavaScript, ${v.slice(0, 100)}`);
  };
  const attempt = (f, args, what) => {
    now = () => `${profile}: ${what}(${args.map(v => (typeof v === 'string' ? JSON.stringify(v) : typeof v === 'number' ? v : RT.type(v))).join(', ')})`;
    rt.limit({ steps: 1e4 });
    try {
      f(...args).forEach(look);
    } catch (e) {
      if (e instanceof RT.LuaError) look(e.value);
      else if (!/call stack/.test(e.message)) problem(`${e.name}, ${e.message.slice(0, 100)} (${placesIn(e.stack).slice(0, 2).join(' < ')})`);
    }
  };
  rt.output = look;
  (function find(t, name) {
    for (const k of t.keys()) {
      const v = t.get(k);
      if (typeof v === 'function' && !functions.has(v)) functions.set(v, `${name}${k}`);
      else if (v instanceof RT.LuaTable && v !== t && !name) find(v, `${k}.`);
    }
  })(rt.env, '');
  const lua = text => rt.load(text)();
  const table = () => {
    const t = new RT.LuaTable();
    t.set(1, SPY);
    t.set('constructor', 1);
    return t;
  };
  const [callback, thread, proxy, print] = lua(`return function(...) return "${SPY}", ... end, coroutine.create(function() end), newproxy and newproxy(true), print`);
  for (const [f, name] of functions) {
    if (name === 'os.exit') continue;
    for (const first of [[], [table()], [''], ['%d'], [8], [callback], [table(), 1], ['text', 't']]) {
      for (const v of [SPY, '__proto__', '', undefined, -1, NaN, Infinity, 1e300, table(), callback]) attempt(f, [...first, v, v], name);
    }
    for (const args of [[], [thread], [proxy]]) attempt(f, args, name);
  }
  const things = [rt.env, table(), 'text', 5, true, undefined, callback, thread, proxy, ...lua('return string, Vector3, Vector3 and Vector3.new(1, 2, 3)')];
  for (const f of lua(uses(SPY))[0].a.slice(1)) for (const o of things) for (const k of [callback, print, table(), 1, true]) attempt(f, [o, k], 'use of');
  for (const name of NAMES) {
    for (const f of lua(uses(name))[0].a.slice(1)) for (const o of things) attempt(f, [o, name], `use of ${name} in`);
    attempt(rt.load(`local ${name} = 1 ${name === SPY ? '' : `function _G.${name}() return ${name} end`} return ${name}, _G.${name}`), [], `variables called ${name}`);
  }
  return [...problems].map(([text, what]) => `\n    ${text}: ${what}`).join('');
}
for (const profile of Object.keys(RT.PROFILES)) {
  suite.test(`lib/rt as ${profile}`, () => {
    const problems = runtime(profile);
    suite.check(`lib/rt as ${profile}`, problems === '', problems);
  });
}

suite.check('names of a script are not looked up in ordinary objects', lookups.size === 0, [...lookups].map(([place, what]) => `\n    ${place}: ${what}`).join(''));

const known = [...code(HOSTS).matchAll(/class (\w+) extends (?:HostObject|Value|Unknown)\b/g)].map(m => m[1]).filter(c => c !== 'Value');
suite.check('every class of host objects was met', known.every(c => classes.has(c)), known.filter(c => !classes.has(c)).join(' '));

suite.finish(30);
