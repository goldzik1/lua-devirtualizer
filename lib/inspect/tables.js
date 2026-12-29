'use strict';
/*
 * Fields of tables and global variables: does the script show everything that is ever assigned to them? Not when their table comes from elsewhere,
 * when somebody else gets it, or when it is changed under a name that is only known at run time.
 */
const { unparen } = require('../dec/naming/nodes');
const { eachSub, walk } = require('../dec/scope');
const { textOf, ENVIRONMENTS } = require('./paths');
const { REQUESTS, REQUEST_METHODS } = require('./requests');

// functions that do not change the named fields of a table they get
const READERS = new Set(['ipairs', 'pairs', 'next', 'unpack', 'table.unpack', 'table.concat', 'table.clear', 'table.remove', 'table.sort',
  'type', 'typeof', 'tostring']);
const HARMLESS = new Set([...READERS, ...REQUESTS, 'table.insert', 'print', 'rawget', 'rawequal', 'json.encode',
  'isreadonly', 'setreadonly', 'table.isfrozen', 'table.freeze', 'table.find', 'rawlen']);
const SEARCHERS = new Set(['pairs', 'next', 'rawget']); // they also give what stands under a name that the script does not say

// functions that put something else into the function they get
const HOOKS = /^(?:hookfunction|hookfunc|replaceclosure|(?:debug\.)?(?:setfenv|setupvalue|setconstant))$/;
const METATABLE = /^(?:debug\.)?get(?:raw)?metatable\(\)/;
const NO_NAME = new Set(['num', 'true', 'false', 'un']); // keys that are no text
const written = new WeakMap(); // table -> its named fields

/** The named fields of a table that is written here, null when it can have others: `{ url = a, [key] = b }` can have b as its url. */
function fieldsIn(e) {
  e = unparen(e);
  if (!e || e.t !== 'table') return null;
  if (!written.has(e)) {
    const isKnown = e.it.every(({ k }) => !k || k.t === 'str' || NO_NAME.has(unparen(k).t) || /^[-+*\/%^]$/.test(unparen(k).op));
    written.set(e, isKnown ? new Map(e.it.filter(({ k }) => textOf(k) !== null).map(({ k, v }) => [k.v, v])) : null);
  }
  return written.get(e);
}

function hasFunction(e) {
  e = unparen(e);
  return Boolean(e) && (e.t === 'func' || (e.t === 'bin' && (hasFunction(e.r) || hasFunction(e.l))));
}

/** Does the script have a method of its own then? Of HttpGet = make() nobody knows, HttpGet = game.HttpGet is the one of the host. */
function isMethod(name, e) {
  e = unparen(e);
  return hasFunction(e) || (REQUEST_METHODS.has(name) && Boolean(e) && !(e.t === 'index' && textOf(e.k) === name));
}

/** The expressions one of which gives the value: a and b or c */
function choices(e) {
  e = unparen(e);
  if (e.t === 'bin' && e.op === 'or') return [...choices(e.l), ...choices(e.r)];
  return e.t === 'bin' && e.op === 'and' ? choices(e.r) : e.t === 'ifexp' ? [...choices(e.a), ...choices(e.b)] : [e];
}

/** One name for a global variable: "GM.run" also for _G.M.run */
const plain = path => path && path.replace(/^G(?:(?:_G|_ENV)\.)+/, 'G');

class Tables {
  constructor(main, values) {
    this.values = values;
    this.facts = values.facts;
    this.requests = new Map(); // table with the parts of a request -> the request
    this.uses = new Map(); // name of a field or global variable -> [{ e, call }]: where it is read, and the call when it is called there
    this.setAt = new Map(); // name of a field -> objects it is assigned to
    this.later = new Map(); // path of a field -> [{ e, i }]: results of a call behind the first, `t.a, t.b = f()`
    this.mixed = new Set(); // paths of tables that get values under computed keys
    this.searched = new Set(); // paths of tables that are read under computed keys
    this.handed = new Map(); // path of a table -> who gets it, see hand()
    this.globals = new Map(); // name -> { defs: [{ e, i, s }] }, `x`, `_G.x` and `getgenv().x` are the same variable
    this.methods = new Set(); // names under which the script itself has functions
    this.hooked = new Set(); // paths of functions that the script changes with one of HOOKS
    this.texts = new Map(); // "HttpGet" -> how often it stands in a text, not behind a dot
    this.isAnyMethodHooked = false; // does the script look at all calls of methods, __namecall?
    this.metatables = []; // { of, e }: what the script puts into metatables of others, such as the one of all texts
    this.isMixedEnvironment = false;
    this.isSearchedEnvironment = false;
    this.environments = []; // who gets the table with all global variables, see hand()
    this.replaced = new Map(); // answers of isReplaced()
    this.called = new Map(); // function that is named in a call -> the call, target of an assignment -> null
    this.known = new Map(); // answers of pathOf()
    this.reached = new Map(); // answers of namesOf()
    this.trying = null; // those that are not final
    this.variables = new Map(Array.from(this.facts.vars.values(), v => [`L${v.order}`, v]));
    walk(main.body, { stat: s => this.stat(s), expr: e => this.expr(e) });
  }

  // ---- what the script does ----
  stat(s) {
    if (s.t === 'compound' && s.l.t !== 'local_') {
      const e = { t: 'bin', op: s.op, l: s.l, r: s.r }, path = s.l.t === 'index' ? this.facts.path(s.l) : null;
      if (path) this.facts.store(path, e);
      this.target(s.l, e, 0, s);
    }
    if (s.t === 'assign') this.facts.values(s.l.length, s.r, (k, e, i) => this.target(s.l[k], e, i, s));
    if (s.t === 'forin' && s.vs[1]) {
      const [list, table] = s.ex, isPairs = list.t === 'call' && /^i?pairs$/.test(this.values.paths.of(list.f) || '');
      const path = this.pathOf(isPairs ? list.a[0] : table || list);
      if (path) this.give(`${path}.*`, null, { t: 'local_', b: s.vs[1] });
    }
    if (s.t === 'return') for (const e of s.r) this.hand(e, null);
    if (s.t === 'forin') for (const e of s.ex) this.search(e);
    if (s.t === 'localin') this.search(s.e);
    if (s.t === 'assign') s.r.forEach((e, k) => this.hand(e, null, s.l[k]));
    if (s.t === 'local') s.r.forEach((e, k) => { if (s.vs[k]) this.hand(e, null, { t: 'local_', b: s.vs[k] }); });
  }

  target(l, e, i, s) {
    this.called.set(l, null);
    this.setGlobal(l, { e, i, s });
    if (l.t !== 'index') return;
    if (e && METATABLE.test(this.values.paths.of(l.o))) this.metatables.push({ of: l.o, e });
    const key = this.keyOf(l);
    if (key === null) {
      const table = this.values.paths.of(l.o);
      if (ENVIRONMENTS.has(table) || table === 'shared') this.isMixedEnvironment = true;
      if (unparen(l.k).t !== 'num') this.mixed.add(this.pathOf(l.o));
      return;
    }
    if (isMethod(key, e)) this.methods.add(key);
    const path = this.pathOf(l);
    if (path && e && !path.includes('*')) {
      // the Collector takes _G.GM.run, getgenv().GM.run and GM.run for three fields: here the last one has the values of all
      if (path !== this.facts.path(l) || !s) this.facts.store(path, e); // s: null for rawset(), which it does not know either
      if (i && this.later.has(path)) this.later.get(path).push({ e, i }); else if (i) this.later.set(path, [{ e, i }]);
    }
    if (this.setAt.has(key)) this.setAt.get(key).push(l.o); else this.setAt.set(key, [l.o]);
  }

  /** Also when it only can be one: env.x after `env = config.env or _G` */
  setGlobal(l, def) {
    const isPossible = l.t === 'index' && textOf(l.k) !== null && this.values.paths.can(l.o).some(name => ENVIRONMENTS.has(name));
    const name = this.globalOf(l) || (isPossible ? l.k.v : null);
    if (name === null) return;
    if (this.globals.has(name)) this.globals.get(name).defs.push(def); else this.globals.set(name, { defs: [def] });
  }

  expr(e) {
    if (e.t === 'str' && e.v === '__namecall') this.isAnyMethodHooked = true;
    const [word, n] = e.t === 'str' ? [e.v, 1] : e.t === 'index' ? [textOf(e.k), -1] : [null, 0];
    if (REQUEST_METHODS.has(word)) this.texts.set(word, (this.texts.get(word) || 0) + n);
    if (e.t === 'call') {
      this.called.set(unparen(e.f), e);
      if (e.a.length === 1 && e.a[0].t === 'table') this.requests.set(e.a[0], e);
      const { paths } = this.values, name = paths.of(e.f);
      const isChange = name === 'debug.setmetatable' || (name === 'rawset' && METATABLE.test(paths.of(e.a[0])));
      if (HOOKS.test(name) && e.a.length) this.hooked.add(this.pathOf(e.a[0]));
      if (name === 'rawset' && e.a.length > 1) this.target({ t: 'index', o: e.a[0], k: e.a[1] }, e.a[2], 0, null);
      // every global name can stand for something else then
      if (name === 'setfenv' && e.a.length && unparen(e.a[0]).t === 'num') this.isMixedEnvironment = true;
      if (isChange && e.a.length) this.metatables.push({ of: name === 'rawset' ? e.a[0] : e, e: e.a[e.a.length - 1] });
      if (SEARCHERS.has(name) && e.a.length) this.search(e.a[0]);
    }
    if (e.t === 'call' || e.t === 'method') this.values.argumentsOf(e).forEach((x, k) => this.hand(x, e, k));
    if (e.t === 'table') {
      for (const { k, v } of e.it) {
        if (textOf(k) === '__index') this.search(v); // whoever has a table with that metatable only reads the other one
        else this.hand(v, null);
        if (textOf(k) !== null && isMethod(k.v, v)) this.methods.add(k.v);
      }
    }
    const call = this.called.get(e), name = e.t === 'method' ? e.name : e.t === 'global' ? e.v : e.t === 'index' ? this.keyOf(e) : null;
    if (call === null) return;
    if (e.t === 'index' && name === null && !this.isNumber(e.k)) this.search(e.o);
    if (name === null) return;
    if (!this.uses.has(name)) this.uses.set(name, []);
    this.uses.get(name).push({ e, call: e.t === 'method' ? e : call });
  }

  /** The name of a field; null when it is only known at run time, or could be taken for a path. */
  keyOf(e) { return textOf(e.k) !== null && !e.k.v.includes('.') ? e.k.v : null; }

  /** Is a key surely no name? */
  isNumber(e) {
    e = unparen(e);
    if (e.t === 'local_') return this.facts.vars.get(e.b).role === 'num';
    return e.t === 'num' || (e.t === 'un' && e.op === '#') || (e.t === 'bin' && /^[-+*/%^]$/.test(e.op));
  }

  /** Somebody reads the table under a name that is only known at run time. */
  search(table) {
    for (const e of choices(table)) {
      if (ENVIRONMENTS.has(this.values.paths.of(e))) this.isSearchedEnvironment = true;
      else this.searched.add(this.pathOf(e));
    }
  }

  /** node: the call that gets the table as its argument k; without a call k is the variable that gets it */
  hand(value, node, k) {
    for (const e of choices(value)) {
      const host = this.values.paths.of(e);
      if (ENVIRONMENTS.has(host) && (node || !k || this.values.paths.of(k) !== host)) this.environments.push({ node, k });
      if (e.t !== 'local_' && e.t !== 'index' && e.t !== 'global') continue;
      const path = this.pathOf(e);
      if (!path || (!node && k && this.pathOf(k) === path)) continue; // another name for it is no other place
      this.give(path, node, node || (k && k.t === 'local_') ? k : null);
    }
  }

  give(path, node, k) { if (this.handed.has(path)) this.handed.get(path).push({ node, k }); else this.handed.set(path, [{ node, k }]); }

  /**
   * As facts.path(), but every way to a global variable gives the same: "GM.run" for M.run, _G.M.run and getgenv().M.run. "L1.*" is an element of a
   * table that is only known at run time: it can be any of the tables in it.
   */
  pathOf(e) {
    e = unparen(e);
    if (!e) return null;
    if (this.known.has(e)) return this.known.get(e);
    const global = this.globalOf(e), base = global === null && e.t === 'index' ? this.pathOf(e.o) : null;
    const path = global !== null ? `G${global}` : e.t === 'index' ? base && `${base}.${this.keyOf(e) || '*'}` : plain(this.facts.path(e));
    this.known.set(e, path);
    return path;
  }

  // ---- global variables ----
  /** "x" for the global variable x, _G.x and getgenv().x; "shared.x" for a field of the table that all scripts of Roblox share */
  globalOf(e) {
    if (e.t === 'global') return e.v;
    if (e.t !== 'index' || textOf(e.k) === null) return null;
    const table = this.values.paths.of(e.o);
    return ENVIRONMENTS.has(table) ? e.k.v : table === 'shared' ? `shared.${e.k.v}` : null;
  }

  /** Everything that is assigned to it, null when others assign to it as well: a script that only gives it a default expects that. */
  global(name) {
    const known = this.globals.get(name);
    if (!known || this.isMixedEnvironment) return null;
    if (known.isOwn === undefined) known.isOwn = known.defs.some(def => !this.isDefault(name, def));
    return known.isOwn ? known.defs : null;
  }

  /** code = code or "x", if not code then code = "x" end */
  isDefault(name, { e, s }) {
    if (e && this.mentions(e, name)) return true;
    for (const { s: around } of this.values.flow.around(s)) if (around.t === 'if' && around.cl.some(({ c }) => this.mentions(c, name))) return true;
    return false;
  }

  mentions(e, name) {
    this.values.step();
    if (this.globalOf(e) === name) return true;
    let found = false;
    eachSub(e, x => { found = found || this.mentions(x, name); });
    return found;
  }

  /** Does the script put something of its own under this name of the host, "syn.request"? Another function of the host is nothing of its own. */
  isReplaced(path) {
    if (!this.replaced.has(path)) this.replaced.set(path, this.hasOwnValue(path));
    return this.replaced.get(path);
  }

  hasOwnValue(path) {
    const names = new Set([path]);
    for (const name of names) {
      if (this.hooked.has(`G${name}`)) return true;
      const slot = this.facts.slots.get(`G${name}`), known = this.globals.get(name);
      const values = [...(slot ? slot.defs : []), ...(known ? known.defs.map(({ e }) => e) : [])].filter(Boolean);
      this.values.step(1 + values.length);
      for (const e of values.flatMap(choices)) {
        if (['nil', 'true', 'false', 'num', 'str', 'table'].includes(e.t)) continue;
        const others = [...this.values.paths.all(e)];
        if (!others.length || others.some(other => other.endsWith(')'))) return true;
        for (const other of others) names.add(other);
      }
    }
    return false;
  }

  /** hookfunction(game.HttpGet, ...), or a function for all methods of the host that looks at the name of this one */
  isMethodHooked(name) { return this.hooked.has(`Ggame.${name}`) || (this.isAnyMethodHooked && this.texts.get(name) > 0); }

  /** The name of the host for a function, null when it has none or when the script puts another one there. */
  hostName(e) {
    const name = this.values.paths.of(e);
    return name === null || this.isReplaced(name) ? null : name;
  }

  /** The same for a choice of several functions: all of their names. */
  hostNames(e) {
    const names = [...this.values.paths.all(e)];
    return names.some(name => this.isReplaced(name)) ? [] : names;
  }

  // ---- fields ----
  /** Is the table with this path made by the script? Then its fields begin with what is written there. */
  isOwn(path, isTable = fieldsIn) {
    const [root, ...keys] = plain(path).split('.'), v = this.variables.get(root);
    let at = root === 'Gshared' && keys.length ? `${root}.${keys.shift()}` : root;
    const known = this.globals.get(at.slice(1)), isGiven = isTable !== fieldsIn && known && !this.isMixedEnvironment;
    const defs = !v ? (isGiven ? known.defs : this.global(at.slice(1))) || [] : v.role === 'local' && !v.fixed ? v.defs.filter(d => d.e) : [];
    this.values.step(defs.length + 1);
    if (!defs.length || !defs.every(({ e }) => isTable(e, at))) return false;
    return keys.every(key => {
      at += `.${key}`;
      const slot = this.facts.slots.get(at);
      this.values.step(slot ? slot.defs.length : 1);
      return Boolean(slot) && slot.defs.length > 0 && slot.defs.every(e => isTable(e, at));
    });
  }

  /** The same for a table that others can have filled before: GM = GM or {}, setmetatable({}, meta). What the script puts there itself counts. */
  isMade(e, path) {
    e = unparen(e);
    if (!e) return false;
    if (e.t === 'bin' && e.op === 'or') return this.pathOf(e.l) === path && this.isMade(e.r, path);
    if (e.t !== 'call') return Boolean(fieldsIn(e));
    const meta = this.hostName(e.f) === 'setmetatable' && fieldsIn(e.a[0]) ? fieldsIn(e.a[1]) : null;
    return Boolean(meta) && !meta.has('__newindex');
  }

  /** Can nobody change named fields of the table without naming them? */
  isClosed(path) { return this.namesOf(path) !== null; }

  /**
   * All paths under which somebody can reach the table with this one: other variables, parameters of functions that get it. null: not known. Who
   * gets it can depend on the answer for other tables with functions, and theirs on this one. So as long as it is looked for it counts as closed:
   * if one of them is not, then none of those that asked for it is.
   */
  namesOf(path) {
    path = plain(path);
    if (this.reached.has(path)) return this.reached.get(path);
    const isFirst = !this.trying, names = new Set([path]);
    if (isFirst) this.trying = new Set();
    this.trying.add(path);
    this.reached.set(path, names);
    let isClosed = false;
    try {
      isClosed = this.follow(names);
    } finally {
      if (!isClosed) {
        for (const other of this.trying) this.reached.delete(other);
        this.trying.clear();
      }
      if (isFirst) this.trying = null;
    }
    if (!isClosed) this.reached.set(path, null);
    return isClosed ? names : null;
  }

  /** Do all other names of the table come from this one? One that the script makes, or a library of the host, but not `M` in M = other. */
  isFirstName(path) {
    return this.isOwn(path, (e, at) => this.isMade(e, at)) || (path[0] === 'G' && !this.globals.has(plain(path).slice(1).split('.', 1)[0]));
  }

  /** Adds to the names of a table those under which it is handed on; false when it leaves what can be seen. */
  follow(names) {
    for (const at of names) {
      const keys = at.split('.');
      let tables = [keys[0]]; // those around it and the table itself, also as elements that are only known at run time
      for (let k = 1; k <= keys.length; k++) {
        const rest = keys.slice(k).map(key => `.${key}`).join('');
        if (!tables.every(table => this.isSeen(table, rest, names))) return false;
        tables = tables.flatMap(table => [`${table}.${keys[k]}`, `${table}.*`]);
      }
    }
    return true;
  }

  isSeen(table, rest, names) {
    const handed = this.handed.get(table) || [];
    this.values.step(1 + handed.length);
    return !this.mixed.has(table) && handed.every(({ node, k }) => {
      const receiver = this.receiver(node, k);
      if (receiver) names.add(receiver + rest);
      return receiver !== null;
    });
  }

  /** The calls of the function in a field or global variable; null when it can be called in other ways. */
  callsOf({ path, name }) {
    const isGlobal = this.variableOf(path) !== null;
    const table = path.slice(0, -name.length - 1), names = isGlobal || !this.isFirstName(table) ? null : this.namesOf(table);
    if (isGlobal ? this.isOpenEnvironment() : !names || this.isSearched(names)) return null;
    const uses = this.uses.get(name) || [];
    this.values.step(uses.length);
    const own = uses.filter(({ e }) => (isGlobal ? this.isGlobal(e, name) : e.t !== 'global' && choices(e.o).some(o => names.has(this.pathOf(o)))));
    return own.every(({ call }) => call) ? own.map(({ call }) => call) : null;
  }

  /** The global variable that a path stands for, null for a field of a table. */
  variableOf(path) {
    const name = plain(path).slice(1);
    return path[0] === 'G' && /^(?:shared\.)?[^.]*$/.test(name) ? name : null;
  }

  /** Can somebody use global variables whose names the script does not say? */
  isOpenEnvironment() {
    this.values.step(1 + this.environments.length);
    return this.isSearchedEnvironment || this.environments.some(({ node, k }) => !node || !this.isHarmless(node, k));
  }

  isGlobal(e, name) { return e.t === 'method' ? ENVIRONMENTS.has(this.values.paths.of(e.o)) : this.globalOf(e) === name; }

  /** Is one of the tables, or one around it, read under computed keys? */
  isSearched(names) {
    for (const at of names) {
      for (let end = at.length; end > 0; end = at.lastIndexOf('.', end - 1)) {
        this.values.step();
        if (this.searched.has(at.slice(0, end))) return true;
      }
    }
    return false;
  }

  isHarmless(node, k) {
    const name = node.t === 'call' ? this.hostName(node.f) : null;
    return HARMLESS.has(name) && !(name === 'table.insert' && k > 0); // a list keeps what it gets
  }

  /** The path of the variable under which somebody gets a table, node and k as in hand(); '' for one who leaves it alone, null: not known. */
  receiver(node, k) {
    if (!node) return k ? this.pathOf(k) : null;
    if (this.isHarmless(node, k)) return '';
    const f = this.values.functionOf(node);
    return f && k < f.params.length ? `L${f.params[k].order}` : null;
  }
}

module.exports = { Tables, READERS, fieldsIn };
