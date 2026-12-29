'use strict';
/*
 * Which expressions give a value its content: through variables, fields of tables, functions of the script and calls such as pcall. The facts
 * come from the Collector of the naming rules. Only what the source says for sure is followed, everything else is unknown.
 *
 * An expression is looked at together with an environment, the arguments of the calls that led into the functions around it.
 */
const { unparen } = require('../dec/naming/nodes');
const { textOf } = require('./paths');
const { Flow } = require('./flow');
const { Tables, READERS, fieldsIn } = require('./tables');
const { PURE } = require('./closed');
const { REQUESTS } = require('./requests');

const LEAF = Symbol('leaf'); // an expression that says itself what it is

const STEPS = 10000, ALL_STEPS = 300000; // for one question and for all of a script: the time stays linear in its size
const DEPTH = 250;
const MANY = 200; // calls of a function, assignments to a variable
class TooMuch extends Error {}

const isMulti = e => e.t === 'call' || e.t === 'method' || e.t === 'vararg';
const NOTHING = { e: null, env: null }, NOBODY = { f: null, env: null };

// functions that run the function they get: index of the function -> index of its first argument
const RUNNERS = new Map([
  ['pcall', [0, 1]], ['xpcall', [0, 2]], ['spawn', [0, 1]], ['task.spawn', [0, 1]], ['task.defer', [0, 1]], ['task.delay', [1, 2]],
]);
// global names that a host has as well
const HOST = new Set([...PURE, ...REQUESTS, ...RUNNERS.keys(), 'readfile', 'LoadResourceFile', 'print', 'warn'].map(name => name.split('.', 1)[0]));
// uses of a table that neither change it nor hand it to somebody who could
const READS = new Set(['field', 'idx', 'key', 'iter', 'cond', 'un', 'bin', 'method']);

/** What the parameters of a function have in one of its calls, and those of the functions around it. */
class Environment {
  constructor(f, values, outer) { this.f = f; this.values = values; this.outer = outer; }

  /** { e, env }, undefined when it is not known */
  get(v) { return v.role === 'param' && v.F === this.f ? this.values[v.paramIndex] : this.outer ? this.outer.get(v) : undefined; }

  /**
   * What is known in a function around the present place. An earlier call can have left something in its variables as well: the parameters of the
   * functions inside of it are not known there, they can come from all who call them.
   */
  static of(env, f) {
    while (env && !env.isAround(f)) env = env.outer;
    return env;
  }

  /** The calls around both places. */
  static shared(a, b) {
    for (; a; a = a.outer) for (let c = b; c; c = c.outer) if (a === c) return a;
    return null;
  }

  isAround(f) {
    while (f && f !== this.f) f = f.parent;
    return Boolean(f);
  }
}

class Values {
  constructor(main, paths) {
    this.paths = paths;
    this.facts = paths.facts;
    this.total = ALL_STEPS;
    this.left = 0;
    this.depth = 0;
    this.active = [];
    this.counts = new Map(); // function -> number of its results
    this.counting = new Set(); // those whose number is not final
    this.known = new Map(); // answers of placesOf() and changesOf(), so that nothing is searched again for the next question
    this.flow = new Flow(main);
    this.tables = new Tables(main, this);
  }

  /** Runs a question about the script, null when the answer would take too long. */
  ask(question) {
    this.left = Math.min(STEPS, this.total);
    const given = this.left;
    try {
      return question();
    } catch (error) {
      if (!(error instanceof TooMuch)) throw error;
      return null;
    } finally {
      this.total -= given - Math.max(this.left, 0);
      this.depth = 0;
      this.active = [];
    }
  }

  step(n = 1) {
    this.left -= n;
    if (this.left < 0) throw new TooMuch();
  }

  once(key, work) {
    if (!this.known.has(key)) this.known.set(key, work());
    return this.known.get(key);
  }

  /** work(nr): the answer for an expression; again(nr): the answer when that expression is part of its own value, `code = code .. more` */
  inside(e, env, again, work) {
    this.step();
    const isCall = e.t === 'call' || e.t === 'method', path = e.t === 'index' ? this.tables.pathOf(e) : null;
    const key = path && !path.includes('*') ? path : e; // "L1.*" can be two elements
    const same = this.active.filter(a => a.key === key);
    // the second round of a function that calls itself stands for all others, see call(); one of the host has no such round
    const isOver = isCall && same.length > 1 && this.functionOf(e, env);
    const last = same.findLast(a => a.env === env) || (isOver ? same[same.length - 1] : null);
    if (last) return again(last.nr);
    if (++this.depth > DEPTH) throw new TooMuch();
    const nr = this.active.length;
    this.active.push({ key, env, nr });
    const answer = work(nr);
    this.active.pop();
    this.depth--;
    return answer;
  }

  /**
   * The expressions one of which gives result number i of e: [{ e, env, i? }], [{ handler }] for an argument of the host, [{ part, env }] for a
   * field that is a part of something from elsewhere, null: unknown. isError: what pcall gives after an error.
   */
  follow(e, env, i) {
    switch (e.t) {
      case 'local_': return this.variable(this.facts.vars.get(e.b), env, e);
      case 'global': return this.global(e.v);
      case 'index': return this.index(e, env);
      case 'ifexp': return [{ e: e.a, env }, { e: e.b, env }];
      case 'bin': return e.op === 'or' ? [{ e: e.l, env }, { e: e.r, env }] : e.op === 'and' ? [{ e: e.r, env }] : LEAF;
      case 'call': case 'method': return this.call(e, env, i);
    }
    return LEAF;
  }

  // ---- variables ----
  /** node: where it is read */
  variable(v, env, node) {
    if (!v || v.fixed || v.defs.length > MANY) return null;
    const { defs, first } = this.flow.reaching(v, node, n => this.step(n)), given = first ? this.given(v, env) : [];
    const own = Environment.of(env, v.F), values = defs.map(d => ({ e: d.e, env: own, i: d.i }));
    return given && (given.length || values.length) ? [...given, ...values] : null;
  }

  /** What a variable has before the first assignment, null when that is not known. */
  given(v, env) {
    const value = env && env.get(v);
    if (value) return [value];
    if (v.role === 'param') return this.argument(v.F, v.paramIndex);
    return v.role === 'gen' ? this.item(v, env) : [];
  }

  global(name) {
    const defs = this.tables.global(name);
    return defs && defs.length <= MANY ? defs.map(({ e, i }) => ({ e, env: null, i })) : null;
  }

  /** for _, url in ipairs(list) do */
  item(v, env) {
    const [list] = v.loop.ex, over = list.t === 'call' && /^i?pairs$/.test(this.tables.hostName(list.f) || '') ? list.a[0] : list;
    return v.loopIndex === 1 && over ? this.elements(over, env) : null;
  }

  /** What a function gets as its parameter number k, from everybody who calls it. */
  argument(f, k) {
    const places = this.once(f, () => this.placesOf(f));
    if (!places || !places.length || places.length > MANY) return null;
    return places.map(({ args, node, at }) => {
      if (args) return this.valueAt(args, k);
      const runner = node.t === 'call' && RUNNERS.get(this.tables.hostName(node.f));
      return runner && runner[0] === at ? this.valueAt(node.a.slice(runner[1]), k) : { handler: { node, at, k } };
    });
  }

  valueAt(args, k) {
    if (k < args.length - 1 || (k === args.length - 1 && !isMulti(args[k]))) return { e: args[k], env: null };
    const last = args[args.length - 1];
    return last && isMulti(last) ? { e: last, env: null, i: k - args.length + 1 } : NOTHING;
  }

  /** Where a function is called or handed over: [{ args } | { node, at }]; null when it can be called from elsewhere. */
  placesOf(f) {
    if (f.role === 'call') return [{ args: f.p.a }];
    if (f.role === 'arg') return [{ node: f.p, at: f.x }];
    if (f.v) {
      const uses = f.v.uses.filter(({ r }) => r !== 'cond');
      if (!uses.every(({ r }) => r === 'call' || r === 'arg')) return null;
      return uses.map(({ r, p, x }) => (r === 'call' ? { args: p.a } : { node: p, at: x }));
    }
    const target = f.stat && f.stat.t === 'assign' && f.x;
    if (target && target.t === 'index' && /^On(?:Server|Client)Invoke$/.test(textOf(target.k) || '')) return [{ node: target, at: 0 }];
    const calls = f.slot && this.tables.callsOf(f.slot);
    return calls && calls.map(node => ({ args: this.argumentsOf(node) }));
  }

  // ---- tables ----
  /** The values that are assigned to a field of the table with this path, a table of the script; null when it can have others. */
  field(table, key, env) {
    const names = this.tables.namesOf(table), others = this.tables.setAt.get(key) || [], values = [];
    this.step(1 + others.length);
    if (!names || others.some(o => !this.isOneOf(o, names) && !this.isOther(o, names))) return null;
    this.step(names.size);
    // those who get the table from there can change it as well
    for (const name of names) values.push(...this.assigned(`${name}.${key}`, name === table ? env : null));
    return values.length > MANY ? null : values;
  }

  /** What the script assigns to a field with this path. */
  assigned(path, env) {
    const slot = this.facts.slots.get(path), later = this.tables.later.get(path) || [], first = slot ? slot.defs : [];
    const v = this.tables.variables.get(path.split('.', 1)[0]), own = v ? Environment.of(env, v.F) : null;
    return [...first.filter(e => !later.some(x => x.e === e)).map(e => ({ e, env: own })), ...later.map(({ e, i }) => ({ e, env: own, i }))];
  }

  /** Is this expression the table with these names? */
  isOneOf(e, names) {
    const path = this.tables.pathOf(e);
    return path !== null && !path.includes('*') && names.has(path);
  }

  /** Is this expression surely another table than the one with these names, which no global variable got? */
  isOther(e, names) {
    if (this.tables.globalOf(unparen(e)) !== null) return true;
    const table = this.tableOf(e, null);
    return Boolean(table) && !(table.v && names.has(`L${table.v.order}`));
  }

  index(e, env) {
    const key = textOf(e.k), name = this.tables.globalOf(e);
    if (key === null) return this.elements(e.o, env) || (this.isExtended(e.o) ? null : LEAF);
    if (name !== null) return this.global(name);
    const path = this.tables.pathOf(e), slot = path && this.facts.slots.get(path); // none for "L1.*"
    const isAssigned = Boolean(slot) && slot.defs.length > 0;
    if (isAssigned && this.tables.isOwn(path.slice(0, -key.length - 1))) return this.field(path.slice(0, -key.length - 1), key, env);
    const table = this.tableOf(e.o, env);
    if (table) return this.fieldOf(table, key);
    if (this.isTouched(e.o, key)) return null;
    if (!isAssigned) return LEAF;
    // the table is not from here: what the script assigns is a default, or a change
    return slot.defs.length > MANY ? null : [...this.assigned(path, env), { part: e, env }];
  }

  /** A table that is not from here, an answer for example: does somebody change this field of it under another name, or under any? */
  isTouched(o, key) {
    const path = this.tables.pathOf(o), others = this.tables.setAt.get(key) || [], v = o.t === 'local_' ? this.facts.vars.get(o.b) : null;
    this.step(1 + others.length + (v ? v.uses.length : 0));
    if (path && this.tables.mixed.has(path)) return true;
    if (v && v.uses.some(({ r, p, x }) => r === 'arg' && x === 0 && p.t === 'call' && this.paths.of(p.f) === 'setmetatable')) return true;
    const isSame = other => path !== null && this.tables.pathOf(other) === path;
    return others.some(other => !isSame(other) && !this.tableOf(other, null) && this.tables.globalOf(unparen(other)) === null);
  }

  /** The same for the elements of a list. */
  isExtended(o) {
    o = unparen(o);
    const v = o.t === 'local_' ? this.facts.vars.get(o.b) : null, changes = v && this.once(v, () => this.changesOf(v));
    return Boolean(v) && (!changes || changes.length > 0);
  }

  fieldOf({ node, env, v, params }, key) {
    const fields = fieldsIn(node);
    if (!fields) return null;
    if (v) return this.field(`L${v.order}`, key, env);
    const values = fields.has(key) ? [{ e: fields.get(key), env }] : [];
    for (const param of params) {
      const changed = this.field(`L${param.v.order}`, key, param.env);
      if (!changed) return null;
      values.push(...changed);
    }
    return values;
  }

  /** The table that an expression stands for. v: the variable that holds it, params: the parameters through which it came here. */
  tableOf(e, env, depth = 0) {
    this.step();
    e = unparen(e);
    if (!e || depth > 20) return null;
    if (e.t === 'table') return { node: e, env, v: null, params: [] };
    const v = e.t === 'local_' ? this.facts.vars.get(e.b) : null, isGiven = Boolean(v && env && env.get(v));
    if (!v || (v.role !== 'local' && !isGiven)) return null;
    const values = this.variable(v, env, e);
    if (!values || values.length !== 1 || !values[0].e || values[0].i) return null;
    const table = this.tableOf(values[0].e, values[0].env, depth + 1);
    return table && (isGiven ? { ...table, params: [...table.params, { v, env }] } : { ...table, v: table.v || v });
  }

  /** Everything that a list can contain, null when that is not known. */
  elements(e, env) {
    const table = this.tableOf(e, env);
    if (!table) return null;
    const { it } = table.node, isOpen = it.length > 0 && !it[it.length - 1].k, values = this.spread(it.map(({ v }) => v), table.env, isOpen);
    for (const { v, env: at } of [...(table.v ? [{ v: table.v, env: table.env }] : []), ...table.params]) {
      const changes = this.once(v, () => this.changesOf(v)), own = Environment.of(at, v.F);
      if (!changes) return null;
      this.step(changes.length);
      for (const { list, ...change } of changes) values.push(...(list ? this.spread(list, own) : [{ ...change, env: own }]));
    }
    this.step(values.length);
    return values;
  }

  /** What is put into the list that a variable holds, null when somebody else can do that. */
  changesOf({ uses }) {
    const changes = [];
    for (const { r, p, s } of uses) {
      const host = r === 'arg' && p.t === 'call' ? this.tables.hostName(p.f) : null, sink = r === 'arg' && this.sinkOf(p);
      if (r === 'setidx' || r === 'setfield') this.facts.values(s.l.length, s.r, (k, e, i) => { if (s.l[k] === p) changes.push({ e, i }); });
      else if (host === 'table.insert') changes.push({ list: p.a.slice(-1) });
      else if (s.t === 'compound' && s.l === p) changes.push({ e: { t: 'bin', op: s.op, l: s.l, r: s.r } });
      else if (sink) changes.push({ handler: { node: sink, at: 'sink' } });
      else if (!READERS.has(host) && !READS.has(r)) return null;
    }
    return changes;
  }

  /** LuaSocket: http.request({ url = url, sink = ltn12.sink.table(parts) }) puts its answer into the list `parts`. Gives the request. */
  sinkOf(call) {
    const place = call.t === 'call' && call.f.t === 'index' && textOf(call.f.k) === 'table' && call.f.o.t === 'index' && textOf(call.f.o.k) === 'sink'
      ? this.facts.placeOf.get(call) : null;
    return place && place.r === 'item' && textOf(place.x.k) === 'sink' ? this.tables.requests.get(place.p) : null;
  }

  // ---- calls ----
  call(e, env, i) {
    if (e.t === 'call') {
      const name = this.tables.hostName(e.f);
      if (name === 'assert') return [this.at(e.a, i, env)];
      if (name === 'tostring' || name === 'debug.traceback' || (name === 'tonumber' && e.a.length === 1)) return i ? [] : [this.at(e.a, 0, env)];
      if (name === 'pcall' || name === 'xpcall') {
        if (!i || !e.a.length) return [];
        // the call that it makes; with a node of its own, so that a function that calls itself is noticed
        if (!e.inner) Object.defineProperty(e, 'inner', { value: { t: 'call', f: e.a[0], a: e.a.slice(name === 'pcall' ? 1 : 2), p: e.p } });
        const failed = i === 1 ? this.failed(e, env, name === 'xpcall' ? e.a[1] : null) || [{ handler: {} }] : [];
        return [{ e: e.inner, env, i: i - 1 }, ...failed.map(x => ({ ...x, isError: true }))];
      }
    }
    const { f, env: outer } = this.closureOf(e, env);
    if (!f) return LEAF;
    const before = this.active.find(a => a.key === e && a.env !== env), given = before ? Environment.shared(before.env, env) : env;
    const args = this.argumentsOf(e), values = f.params.map((v, k) => {
      // The second round of a function that calls itself: a parameter that it hands on as it is stays the same. The others get what any call can
      // give them, because later rounds can move that from one to the next.
      const isKept = before && args[k] && args[k].t === 'local_' && this.facts.vars.get(args[k].b) === v && !v.defs.length;
      return isKept && env && env.get(v) || this.at(args, k, given);
    });
    const inner = new Environment(f, values, outer);
    this.step(f.params.length);
    return f.rets.map(list => this.at(list, i, inner));
  }

  /** What pcall and xpcall give after an error: its text, or what the handler makes of it. The messages of the host itself are no code. */
  failed(e, env, handler) {
    const errors = this.errorsOf(this.functionOf(e.inner, env));
    if (this.tables.hostName(e.a[0]) === 'error') errors.push(this.at(e.inner.a, 0, env));
    if (!handler || this.tables.hostName(handler) === 'debug.traceback') return errors;
    const { f, env: outer } = this.closureOf({ t: 'call', f: handler }, env);
    if (!f) return /^(?:print|warn)$/.test(this.tables.hostName(handler) || '') ? [] : null;
    return errors.concat(NOTHING).flatMap(error => {
      const inner = new Environment(f, f.params.map((_, k) => (k ? NOTHING : error)), outer);
      return f.rets.map(list => this.at(list, 0, inner));
    });
  }

  /** What a function of the script, and those that it calls, hand to error() and assert(). */
  errorsOf(f) {
    const open = f ? [f] : [], seen = new Set(open), errors = [];
    for (const { acts } of open) {
      this.step(acts.length);
      for (const { k, node } of acts) {
        if (k !== 'call' && k !== 'method') continue;
        const name = k === 'call' ? this.tables.hostName(node.f) : null;
        if (name === 'error' || name === 'assert') {
          const error = this.at(node.a, name === 'error' ? 0 : 1, null);
          // assert(load(code)): the second result of a function of the host is one of its messages
          if (error.e && (!error.i || this.functionOf(error.e))) errors.push(error);
          continue;
        }
        // a function that is handed on can run at once
        for (const next of [this.functionOf(node), ...node.a.map(x => this.facts.byNode.get(x))]) {
          if (next && !seen.has(next)) { seen.add(next); open.push(next); }
        }
      }
    }
    return errors;
  }

  /** Value number k of a list of expressions, whose last one can give several. */
  at(list, k, env) {
    const value = this.valueAt(list, k);
    return value.e ? { ...value, env } : value;
  }

  /** Everything that a list of expressions gives: the last one can have several results. */
  spread(list, env, isOpen = true) {
    const values = list.map(e => ({ e, env })), last = list[list.length - 1], n = last && isOpen ? this.resultsOf(last, env) : 0;
    for (let i = 1; i < n; i++) values.push({ e: last, env, i });
    return values;
  }

  /** How many results of a call are worth a look: the others of a function of the host are as unknown as its first one. */
  resultsOf(e, env) {
    if (e.t !== 'call' && e.t !== 'method') return 1;
    this.step();
    const isProtected = e.t === 'call' && /^x?pcall$/.test(this.tables.hostName(e.f) || '');
    if (isProtected && e.a.length) return 1 + this.resultsOf({ t: 'call', f: e.a[0], a: [] }, env);
    const f = this.functionOf(e, env);
    if (!f || this.counts.has(f)) return f ? this.counts.get(f) : 1;
    const isFirst = !this.counting.size;
    this.counting.add(f);
    this.counts.set(f, 1); // for a function that calls itself
    let n = null;
    try {
      this.step(f.rets.length);
      n = f.rets.reduce((most, list) => Math.max(most, list.length ? list.length - 1 + this.resultsOf(list[list.length - 1], null) : 0), 1);
      return n;
    } finally {
      // those that asked for one whose count was not final yet are counted again
      if (isFirst || n === null) { for (const other of this.counting) this.counts.delete(other); this.counting.clear(); }
      if (n !== null) this.counts.set(f, n);
    }
  }

  argumentsOf(node) { return node.t === 'method' ? [node.o, ...node.a] : node.a; }

  /** The function of the script that a call runs, null when that is not sure. */
  functionOf(node, env = null) { return this.closureOf(node, env).f; }

  /** The same with the environment in which the function was made. */
  closureOf(node, env) {
    const f = node.t === 'method' ? null : unparen(node.f), table = f ? null : this.tables.pathOf(node.o);
    const path = f ? this.tables.pathOf(f) : table && `${table}.${node.name}`;
    if (this.tables.hooked.has(path)) return NOBODY;
    if (!f) return { f: this.functionAt(path, node), env: null };
    if (f.t === 'func') return { f: this.facts.byNode.get(f), env };
    if (f.t === 'global' || f.t === 'index') return { f: this.functionAt(path, node), env: null };
    if (f.t !== 'local_') return NOBODY;
    const v = this.facts.vars.get(f.b), given = env && env.get(v);
    if (given) {
      const values = v.defs.length ? this.variable(v, env, f) : [given], only = values && values.length === 1 && !values[0].i ? values[0] : NOTHING;
      return only.e && unparen(only.e) !== f ? this.closureOf({ t: 'call', f: only.e }, only.env) : NOBODY;
    }
    return v.role !== 'param' && v.fn ? { f: v.fn, env: Environment.of(env, v.F) } : { f: this.functionAt(path, this.sourceOf(v)), env: null };
  }

  /** Where a variable gets its value: `tostring` in local text = tostring */
  sourceOf(v) {
    let e = null;
    for (; v && v.defs.length === 1 && v.defs[0].e; v = e.t === 'local_' ? this.facts.vars.get(e.b) : null) { this.step(); e = unparen(v.defs[0].e); }
    return e;
  }

  /** The function in a field or global variable, when nobody can put another one there. node: where it is read or called */
  functionAt(path, node) {
    const global = path && this.tables.variableOf(path), end = path && !global ? path.lastIndexOf('.') : -1, table = path && path.slice(0, end);
    const isField = end > 0 && this.tables.isFirstName(table);
    const values = global ? this.global(global) : isField ? this.field(table, path.slice(end + 1), null) : null;
    const e = values && values.length === 1 ? unparen(values[0].e) : null;
    if (!e) return null;
    // until the script has put its own function there, tostring() is the one of the host
    if (path[0] === 'G' && HOST.has(path.slice(1).split('.', 1)[0]) && !(node && this.flow.isBefore(e, node.p))) return null;
    return e.t === 'func' ? this.facts.byNode.get(e) : e.t === 'local_' ? this.facts.vars.get(e.b).fn : null;
  }
}

module.exports = { Values, LEAF };
