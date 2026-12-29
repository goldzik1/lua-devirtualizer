'use strict';
/*
 * Scripts in the texts of a program: loadstring("..."). When such a script is protected its source can take the place of the text, because the
 * program does nothing with it but have it compiled. One that is measured or written to a file as well has to stay what it is.
 *
 *   textsIn(ast) -> Map: text -> { nodes, statements, isAlone }
 *     nodes       the constants with this text that are compiled
 *     statements  [{ list, s }], the statements they stand in, and the list of each
 *     isAlone     false if the program does something else with one of them, too
 *   onlyTextOf(ast) -> the text of a script that does nothing but start the one in it: loadstring("...")(), return assert(load("..."))(...)
 *     null if it does more
 */
const { walk, eachSub, eachExpr, eachBody, isConst } = require('../dec/scope');
const { isSource } = require('./loaders');

const COMPILERS = new Set(['loadstring', 'load']);
const ENVIRONMENTS = new Set(['_G', '_ENV', 'getfenv', 'getgenv', 'getrenv']); // global tables and functions that return one
const HOOK = /^(?:hook|replace|detour)/; // hookfunction(loadstring, f): from then on f gets the texts

const bare = e => { while (e.t === 'paren') e = e.e; return e; };
const isEnvironment = e => { e = bare(e); return e.t === 'global' ? ENVIRONMENTS.has(e.v) : e.t === 'call' && e.f.t === 'global' && ENVIRONMENTS.has(e.f.v); };

/** f(e, s, list) for every expression e, with the statement around it and the list that one stands in */
function eachPlace(list, f) {
  for (const s of list) {
    const look = e => {
      f(e, s, list);
      if (e.t === 'func') eachPlace(e.body, f);
      else eachSub(e, look);
    };
    eachExpr(s, look);
    eachBody(s, body => eachPlace(body, f));
  }
}

class Texts {
  constructor(main) {
    this.main = main;
    this.replaced = new Set(); // variables that get another value later, and compilers that the program puts something else in the place of
    this.values = new Map(); // variable -> { e, s, list }: what it is declared with, and where
    this.reads = new Map(); // variable -> number of places that read it
    walk(main.body, {
      expr: e => {
        if (e.t === 'local_') this.reads.set(e.b, (this.reads.get(e.b) || 0) + 1);
        if (e.t === 'call' && e.f.t === 'global' && HOOK.test(e.f.v) && e.a.length) this.replace(e.a[0]);
      },
      stat: s => (s.t === 'assign' ? s.l : s.t === 'compound' ? [s.l] : []).forEach(l => this.replace(l)),
      block: list => list.forEach(s => {
        if (s.t === 'local') s.vs.slice(0, s.r.length).forEach((b, i) => this.values.set(b, { e: bare(s.r[i]), s, list }));
      }),
    });
  }

  replace(e) { this.replaced.add(e.t === 'local_' ? e.b : e.t === 'global' ? e.v : e.t === 'index' && isConst(e.k) ? e.k.v : null); }

  /** What a variable stands for all the time */
  valueOf(e) { return e.t === 'local_' && !this.replaced.has(e.b) ? this.values.get(e.b) : undefined; }

  isCompiler(e) {
    e = bare(e);
    if (e.t === 'global') return COMPILERS.has(e.v) && !this.replaced.has(e.v);
    if (e.t === 'index') return isEnvironment(e.o) && isConst(e.k) && COMPILERS.has(e.k.v) && !this.replaced.has(e.k.v);
    if (e.t === 'bin') return e.op === 'or' && this.isCompiler(e.l) && this.isCompiler(e.r); // loadstring or load
    const value = this.valueOf(e);
    return value !== undefined && this.isCompiler(value.e);
  }

  /** The text that a call has compiled: loadstring(text), pcall(loadstring, text) */
  textOf({ f, a }) {
    const isPassed = f.t === 'global' && f.v === 'pcall' && a.length > 1 && this.isCompiler(a[0]);
    return isPassed ? bare(a[1]) : a.length && this.isCompiler(f) ? bare(a[0]) : null;
  }

  find() {
    const found = new Map(), compiled = new Map(); // compiled: variable with a text -> number of calls that compile it
    const add = (node, { s, list }, isAlone) => {
      if (!found.has(node.v)) found.set(node.v, { nodes: [], statements: [], isAlone: true });
      const it = found.get(node.v);
      it.nodes.push(node);
      it.isAlone = it.isAlone && isAlone;
      if (!it.statements.some(x => x.s === s)) it.statements.push({ list, s });
    };
    eachPlace(this.main.body, (e, s, list) => {
      const text = e.t === 'call' ? this.textOf(e) : null, value = text && this.valueOf(text);
      if (text && text.t === 'str') add(text, { s, list }, true);
      else if (value && value.e.t === 'str') compiled.set(text.b, (compiled.get(text.b) || 0) + 1);
    });
    for (const [b, n] of compiled) add(this.values.get(b).e, this.values.get(b), this.reads.get(b) === n);
    return new Map([...found].filter(([text]) => isSource(text)));
  }
}

const textsIn = ast => new Texts(ast.main || ast).find();

function onlyTextOf(ast) {
  const main = ast.main || ast, [s, ...others] = main.body;
  const call = s && !others.length ? (s.t === 'return' && s.r.length === 1 ? bare(s.r[0]) : s.t === 'call' ? s.e : null) : null;
  if (!call || call.t !== 'call' || call.a.some(e => e.t !== 'vararg')) return null;
  const f = bare(call.f), made = f.t === 'call' && f.f.t === 'global' && f.f.v === 'assert' && f.a.length ? bare(f.a[0]) : f;
  // load(text, name, mode, environment): with an environment of its own the script is more than its text
  if (made.t !== 'call' || made.a.length > 3 || !made.a.every(e => isConst(bare(e))) || !new Texts(main).isCompiler(made.f)) return null;
  const [text] = made.a.map(bare);
  return text && text.t === 'str' ? text.v : null;
}

module.exports = { textsIn, onlyTextOf, isEnvironment };
