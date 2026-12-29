'use strict';
/*
 * The names under which a script reaches the functions of its host: "http.request" for http.request, _G.http["request"] and a variable that holds it.
 *
 *   of(e)   the name that a value has for sure, else null: the origins of code are built on it
 *   can(e)  all names that it can have, for the list of what a script reaches: `config.env or _G` can be the environment
 */
const { unparen, refers } = require('../dec/naming/nodes');
const { Collector } = require('../dec/naming/collect');

const ENVIRONMENTS = new Set(['_G', '_ENV', 'getfenv()', 'getgenv()', 'getrenv()']);
// setmetatable({}, { __index = _G }): what it does not have itself comes from the environment, but what is assigned to it stays there
const HEIR = 'setmetatable(_G)';

// they give the same object, or a function that does the same as the one they get
const WRAPPERS = new Set(['cloneref', 'clonereference', 'clonefunction', 'newcclosure']);
const SERVICES = /^(?:GetService|service|getService|FindService|FindFirstChildOfClass|FindFirstChildWhichIsA)$/;

// uses of a table that give it no fields under names that nobody can read in the script
const NAMED_USES = new Set(['field', 'setfield', 'idx', 'cond']);

const UNKNOWN = [null];
const MANY = 50; // names of one value, assignments to one field
const DEPTH = 50;

const textOf = e => (e && e.t === 'str' ? e.v : null);
/** function(value) return value end, what scripts take where cloneref is missing */
const givesArgument = ({ params, body: [s, ...others] }) =>
  Boolean(s) && !others.length && s.t === 'return' && s.r.length === 1 && refers(s.r[0], params[0]);
const moduleOf = name => name.replace(/^.*[./]/s, '');

function join(base, key) {
  if (base === null || key === null) return null;
  if (ENVIRONMENTS.has(base) || base === HEIR) return key;
  return base === 'package.loaded' ? moduleOf(key) : `${base}.${key}`;
}

/** The call whose result is number i of pcall(getfenv): `local ok, env = pcall(getfenv)` */
function protectedCall(e, i) {
  const isProtected = i === 1 && e.t === 'call' && e.f.t === 'global' && e.f.v === 'pcall' && e.a.length > 0;
  return isProtected ? { t: 'call', f: e.a[0], a: e.a.slice(1), p: e.p } : undefined;
}

/** Is there one name for all of them? Any environment will do. */
const agree = names => names.length > 0 && !names.includes(null) && (names.length === 1 || names.every(name => ENVIRONMENTS.has(name)));

class Paths {
  constructor(main) {
    this.facts = new Collector(main);
    this.values = new Map(); // variable -> expressions
    this.fields = new Map(); // variable of `local load in _G` (CfxLua) -> _G.load
    this.aliases = new Map(); // variable -> the only expression that gives it a value
    this.known = new Map(); // expression, variable or path of a field -> its names
    this.possible = new Map(); // expression -> the answer of can()
    for (const v of this.facts.vars.values()) {
      const values = this.valuesOf(v);
      this.values.set(v.b, values);
      if (values && values.length === 1) this.aliases.set(v.b, values[0]);
    }
    // in the order of the script, so that a long chain of variables needs no deep recursion
    for (const b of this.values.keys()) this.names({ t: 'local_', b });
  }

  /** The expressions that give a variable its values besides nil, which nobody can call or read; null when it can have others. */
  valuesOf(v) {
    if (v.role !== 'local' && v.role !== 'func' && v.role !== 'param') return null;
    // of a parameter only when the function is called where it stands: (function(env) ... end)(getfenv())
    if (v.role === 'param' && v.F.role !== 'call') return null;
    const given = v.role === 'param' ? [v.F.p.a[v.paramIndex]] : [];
    if (v.role === 'param' && !given[0] && v.F.p.a.length) return null; // the last argument can give several values
    const { b, decl } = v;
    if (decl && decl.t === 'localin') {
      this.fields.set(b, { t: 'index', o: decl.e, k: { t: 'str', v: b.name }, p: decl.p });
      given.push(this.fields.get(b));
    }
    const added = v.defs.map(({ e, i }) => {
      if (i) return protectedCall(e, i);
      return e && e.t === 'bin' && e.op === 'or' && refers(unparen(e.l), v.b) ? e.r : e; // `env = env or getfenv()` adds only the right side
    });
    return added.includes(undefined) ? null : [...given, ...added].filter(e => e && e.t !== 'nil');
  }

  of(e) {
    const names = this.names(e);
    return agree(names) ? names[0] : null;
  }

  can(e, depth = 0) {
    if (!this.possible.has(e)) {
      const [object, key] = this.partsOf(e) || [], holders = object && depth < DEPTH ? this.holders(object, depth + 1) : [];
      const names = new Set([...this.names(e), ...holders.map(name => join(name, textOf(key)))]);
      this.possible.set(e, [...names].filter(name => name !== null));
    }
    return this.possible.get(e);
  }

  /** can() for something whose fields are read. In `env = getfenv()` without local others can assign to it as well: nothing to rely on */
  holders(e, depth = 0) {
    const names = this.can(e, depth), x = unparen(e), slot = x.t === 'global' ? this.facts.slots.get(`G${x.v}`) : null;
    return slot && slot.defs.length <= MANY ? [...names, ...slot.defs.flatMap(d => this.names(d))] : names;
  }

  /** All names of a value; null among them: it can be something else as well. */
  names(e, depth = 0) {
    e = unparen(e);
    if (!e || e.t === 'nil' || e.t === 'false') return [];
    return this.once(e.t === 'local_' ? e.b : e, depth, () => this.namesOf(e, depth + 1));
  }

  /** The answer for a value that is a part of itself is: not known. */
  once(key, depth, work) {
    if (!this.known.has(key)) {
      this.known.set(key, UNKNOWN);
      const names = depth < DEPTH ? [...new Set(work())] : UNKNOWN;
      if (names.length <= MANY) this.known.set(key, names);
    }
    return this.known.get(key);
  }

  namesOf(e, depth) {
    switch (e.t) {
      case 'global': return [e.v];
      case 'local_': return this.variable(e, depth);
      case 'index': return this.field(e.o, textOf(e.k), depth);
      case 'bin':
        if (e.op === 'or') return [...this.names(e.l, depth), ...this.names(e.r, depth)];
        return e.op === 'and' ? this.names(e.r, depth) : UNKNOWN;
      case 'ifexp': return [...this.names(e.a, depth), ...this.names(e.b, depth)];
      case 'func': return givesArgument(e) ? ['cloneref'] : UNKNOWN;
      case 'method': return SERVICES.test(e.name) ? [textOf(e.a[0])] : UNKNOWN;
      case 'call': return this.names(e.f, depth).flatMap(f => (f === null ? UNKNOWN : this.result(f, e.a, depth)));
    }
    return UNKNOWN;
  }

  variable(e, depth) {
    const values = this.values.get(e.b), names = values ? values.flatMap(x => this.names(x, depth)) : UNKNOWN, v = this.facts.vars.get(e.b);
    if (names.includes(HEIR) && !v.uses.every(({ r }) => NAMED_USES.has(r))) return [...names, null];
    if (names.length && !names.includes(null) && (values.length === 1 || agree(names))) return names;
    const library = this.library(e);
    if (library) return [library];
    // which of several values it has here is not known; a table can get its metatable later
    const makers = (v ? v.uses : []).filter(({ r, p, x }) => r === 'arg' && x === 0 && p.t === 'call');
    const heirs = makers.flatMap(({ p }) => (this.of(p.f) === 'setmetatable' && this.heir(p.a, depth)) || []);
    return [...(values && values.length === 1 ? names : UNKNOWN), ...heirs];
  }

  /** "http" for a variable with the result of a function of the script around require("socket.http") */
  library(e) {
    const path = this.facts.path(e);
    return path && path[0] === 'G' ? path.slice(1) : null;
  }

  /** What a function of the host gives. */
  result(f, args, depth) {
    const name = textOf(args[0]);
    if (f === 'require' && name !== null) return [moduleOf(name)];
    if (f === 'rawget' && args.length > 1) return this.field(args[0], textOf(args[1]), depth);
    if (WRAPPERS.has(f)) {
      const slot = this.facts.slots.get(`G${f}`), isHost = !slot || slot.defs.every(x => this.isWrapper(x)); // or has the script another one?
      return isHost ? this.names(args[0], depth) : [...this.names(args[0], depth), null];
    }
    return (f === 'setmetatable' && this.heir(args, depth)) || (this.isOfHost(f, depth) ? [`${f}()`] : [`${f}()`, null]);
  }

  /** Is it getgenv() of the host, or one of the script that gives an environment as well? getgenv = getgenv or function() return _G end */
  isOfHost(f, depth) {
    const slot = ENVIRONMENTS.has(`${f}()`) ? this.facts.slots.get(`G${f}`) : null;
    const functions = slot ? slot.defs.flatMap(e => (e.t === 'bin' ? [e.l, e.r] : [e])).map(unparen).filter(e => e.t === 'func') : [];
    return functions.every(node => {
      const { rets } = this.facts.byNode.get(node);
      return rets.length > 0 && rets.every(([e]) => agree(this.names(e, depth)) && ENVIRONMENTS.has(this.names(e, depth)[0]));
    });
  }

  /** setmetatable({}, { __index = _G }); null for one with other fields */
  heir(args, depth) {
    const [table, meta] = args.map(unparen), index = meta && meta.t === 'table' ? meta.it.find(it => textOf(it.k) === '__index') : null;
    const names = index ? this.names(index.v, depth) : [];
    if (!names.some(name => ENVIRONMENTS.has(name))) return null;
    return table.t === 'table' && !table.it.length && agree(names) ? [HEIR] : [HEIR, null];
  }

  field(o, key, depth) {
    const bases = this.names(o, depth), names = bases.map(base => join(base, key));
    if (key === null || !(bases.includes(null) || bases.includes(HEIR))) return names;
    // a table of the script: what it puts there itself, but others can change it as well
    const path = this.facts.path(o), slot = path && this.facts.slots.get(`${path}.${key}`);
    if (!slot || !slot.defs.length || slot.defs.length > MANY) return names;
    return [...names, null, ...this.once(slot, depth, () => slot.defs.flatMap(x => this.names(x, depth)))];
  }

  isWrapper(f) {
    const names = this.names(f);
    return names.length > 0 && names.every(name => WRAPPERS.has(name));
  }

  /** package.loaded, whose fields are modules and no functions */
  isTableOfModules(e) { return this.of(e) === 'package.loaded'; }

  /** [object, key] of x.name, x[key] and rawget(x, key), null for everything else */
  partsOf(e) {
    if (e.t === 'index') return [e.o, e.k];
    return e.t === 'call' && e.a.length > 1 && this.of(e.f) === 'rawget' ? [e.a[0], e.a[1]] : null;
  }

  /** All names that the value of an expression can have: `syn and syn.request or request` has two. */
  all(e) {
    const names = new Set(), seen = new Set();
    const look = x => {
      x = unparen(x);
      if (!x || seen.has(x) || seen.size > 50) return; // a variable that is used twice is not followed twice
      seen.add(x);
      if (x.t === 'bin' && x.op === 'or') { look(x.l); look(x.r); return; }
      if (x.t === 'bin' && x.op === 'and') { look(x.r); return; }
      if (x.t === 'ifexp') { look(x.a); look(x.b); return; }
      if (x.t === 'local_') { look(this.aliases.get(x.b)); return; }
      if (x.t === 'call' && this.isWrapper(x.f) && !this.names(x).includes(null)) { look(x.a[0]); return; }
      const path = this.of(x);
      if (path !== null) names.add(path);
    };
    look(e);
    return names;
  }
}

module.exports = { Paths, ENVIRONMENTS, HEIR, textOf };
