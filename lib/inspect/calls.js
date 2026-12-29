'use strict';
// What a function is called with where a script names it: load(code), (loadstring or load)(code), pcall(load, code), local run = load ... run(code).
const { walk } = require('../dec/scope');
const { unparen } = require('../dec/naming/nodes');

// functions that run the function they get: index of the function, index of its first argument
const RUNNERS = new Map([
  ['pcall', [0, 1]], ['xpcall', [0, 2]], ['spawn', [0, 1]], ['task.spawn', [0, 1]], ['task.defer', [0, 1]], ['task.delay', [1, 2]],
  ['coroutine.resume', [0, 1]],
]);
// functions whose result does the same as the function they get
const AROUND = new Set(['coroutine.wrap', 'coroutine.create', 'clonefunction', 'newcclosure']);

const COMPARED = new Set(['cond', 'bin', 'un']); // uses that do not call it
const UNKNOWN = []; // the arguments of whoever else gets the function

class Calls {
  constructor(main, paths) {
    this.paths = paths;
    this.facts = paths.facts;
    this.lists = new Map(); // node that names a function -> lists of arguments
    walk(main.body, { expr: e => { if (e.t === 'call') for (const { f, args } of this.made(e)) this.name(f, [args]); } });
    for (const [b, value] of paths.aliases) this.variable(b, value);
  }

  /** What a call runs, with its arguments: of pcall(load, code) this is pcall as well as load. */
  made(call) {
    const list = [{ f: call.f, args: call.a }], places = RUNNERS.get(this.paths.of(call.f));
    if (places && call.a[places[0]]) list.push({ f: call.a[places[0]], args: call.a.slice(places[1]) });
    return list.map(({ f, args }) => ({ f: this.inside(f), args }));
  }

  /** The function itself, without those around it: coroutine.wrap(load) */
  inside(f) {
    f = unparen(f);
    while (f.t === 'call' && f.a[0] && AROUND.has(this.paths.of(f.f))) f = unparen(f.a[0]);
    return f;
  }

  /** f can be a choice of several functions */
  name(f, lists) {
    f = this.inside(f);
    const isChoice = f.t === 'bin' && f.op === 'or';
    if (isChoice) this.name(f.l, lists);
    if (isChoice || (f.t === 'bin' && f.op === 'and')) this.name(f.r, lists);
    else this.lists.set(f, lists);
  }

  variable(b, value) {
    const lists = this.facts.vars.get(b).uses.filter(({ r }) => !COMPARED.has(r)).map(({ r, p, x }) => {
      if (r === 'call') return p.a;
      const places = r === 'arg' && p.t === 'call' ? RUNNERS.get(this.paths.of(p.f)) : null;
      return places && places[0] === x ? p.a.slice(places[1]) : UNKNOWN;
    });
    if (lists.length) this.name(value, lists);
  }

  /** Argument number k, as an expression that can be any of them when there are several calls; null when there is none. */
  argument(f, k) {
    const all = (this.lists.get(f) || []).map(list => list[k]);
    return all.length && all.every(Boolean) ? all.reduce((l, r) => ({ t: 'bin', op: 'or', l, r })) : null;
  }
}

module.exports = { Calls };
