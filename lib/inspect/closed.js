'use strict';
/*
 * Is a value made by the script alone, from its own texts and numbers? Then a decoder, string.char or gsub has built the text that it loads.
 *
 * Everything that the value is made of has to be closed: operands, arguments, the bodies of functions and what is assigned to variables. A text stays
 * what it is, but others can put something into a list or a buffer: the way of these through the script is followed as well, see goes().
 */
const { eachSub, eachExpr, eachBody, walk } = require('../dec/scope');
const { unparen } = require('../dec/naming/nodes');
const { textOf } = require('./paths');
const { READERS } = require('./tables');

const PURE = new Set(['string', 'table', 'math', 'bit', 'bit32', 'utf8', 'buffer', 'tostring', 'tonumber', 'type', 'typeof', 'pairs', 'ipairs',
  'next', 'select', 'unpack', 'assert', 'error', 'pcall', 'rawget', 'rawset', 'rawlen', 'rawequal']);
// their results are texts, numbers and functions, never a list or a buffer
const GIVES_TEXT = /^(?:string\.(?!split$)\w+|(?:math|bit|bit32|utf8)\.\w+|table\.concat|buffer\.(?!create|from)\w+|tostring|tonumber|type|typeof)$/;
const GIVES_LIST = /^(?:string\.split|table\.(?:create|pack)|buffer\.(?:create|fromstring))$/; // new ones, with nothing but the arguments
const TEXT_METHODS = /^(?:byte|find|format|gmatch|gsub|len|lower|match|rep|reverse|sub|upper|pack|unpack)$/;
const LIBRARY = /^G(string|table|math|bit|bit32|utf8|buffer)$/;

const isSeveral = e => e.t === 'call' || e.t === 'method' || e.t === 'vararg';

class Closed {
  constructor(values, main) {
    this.values = values;
    this.main = main;
    this.answers = new Map(); // of earlier questions; not of the parts of e, which can depend on parameters of a function around them
    this.texts = new Map(); // variable -> does it only get values that nobody can put anything into?
    this.flat = new Map(); // variable -> is it a new list that only gets such values?
    this.globals = new Map(); // name -> its variable
    this.places = null; // expression -> { p, f }: the expression or statement around it, the node of its function
    this.names = new Map(); // variable or name of a global variable -> the expressions that name it
  }

  /** e: an expression, or the node of a function */
  test(e) {
    if (!this.answers.has(e)) {
      this.seen = new Set();
      this.kept = new Set(); // what everyCaller() has looked at
      this.answers.set(e, this.isPlain() && this.expr(e));
    }
    return this.answers.get(e);
  }

  // ---- what a value is made of ----
  expr(e) {
    if (this.seen.has(e)) return true;
    this.values.step();
    this.seen.add(e);
    switch (e.t) {
      case 'local_': return this.variable(this.values.facts.vars.get(e.b));
      case 'global': return this.global(e.v);
      case 'func': return this.block(e.body);
      case 'vararg': return false; // of whom? The arguments of the script come from outside
      case 'method': if (!this.isIntact('string', e.name)) return false; break;
      case 'index': {
        const name = this.values.tables.globalOf(e);
        if (name !== null) return this.global(name);
        if (this.values.tables.hooked.has(this.values.tables.pathOf(e))) return false;
        const library = LIBRARY.exec(this.values.facts.path(e.o) || '');
        if (library && !this.isIntact(library[1], textOf(e.k))) return false;
      }
    }
    let closed = true;
    eachSub(e, x => { closed = closed && this.expr(x); });
    return closed;
  }

  block(list) {
    return list.every(s => {
      let closed = true;
      eachExpr(s, x => { closed = closed && this.expr(x); });
      eachBody(s, b => { closed = closed && this.block(b); });
      return closed;
    });
  }

  global(name) {
    const { tables } = this.values;
    if (tables.hooked.has(`G${name}`)) return false;
    if (!tables.globals.has(name)) return PURE.has(name) && !tables.isMixedEnvironment;
    const v = this.globalVariable(name);
    if (!v || this.seen.has(v)) return Boolean(v);
    this.seen.add(v);
    if (!v.defs.every(({ e }) => !e || (this.expr(e) && this.everyCaller(e)))) return false;
    return this.isTextVariable(v) || this.nodes(name).every(e => this.goes(e, v));
  }

  /** A global variable that only this script sets looks like one of a function around the script, and so does `bit32 = bit32 or bit`. */
  globalVariable(name) {
    const { tables } = this.values, isLibrary = PURE.has(name) && tables.globals.has(name) && !tables.isMixedEnvironment;
    const defs = isLibrary ? tables.globals.get(name).defs : tables.global(name);
    if (!this.globals.has(name)) this.globals.set(name, defs && { b: name, role: 'local', defs, F: { node: null } });
    return this.globals.get(name);
  }

  /** The variable that an expression names, null when it is something else. */
  named(e) {
    e = unparen(e);
    if (e.t === 'local_') return this.values.facts.vars.get(e.b);
    const name = this.values.tables.globalOf(e);
    return name === null ? null : this.globalVariable(name);
  }

  /** What the script puts into a library of the host has to be made by the script as well: `function string.fetch(url)` is a method of all texts. */
  isIntact(library, key) {
    const own = key !== null && this.values.field(`G${library}`, key, null);
    return Boolean(own) && !this.values.tables.hooked.has(`G${library}.${key}`) && own.every(({ e }) => this.expr(e));
  }

  /** With a metatable of the script every operation on a text can run a function: what stands in it has to be made by the script as well. */
  isPlain() {
    return this.values.tables.metatables.every(({ of, e }) => this.isElsewhere(of) || this.expr(e));
  }

  /** Is it surely not the metatable of texts, but that of `game` or of a table of the script? */
  isElsewhere(e, depth = 0) {
    const { paths } = this.values;
    this.values.step();
    e = unparen(e);
    if (!e || depth > 20) return false;
    if (e.t !== 'call') return this.isElsewhere(e.t === 'index' ? e.o : e.t === 'local_' ? paths.aliases.get(e.b) : null, depth + 1);
    return paths.of(e.a[0]) === 'game' || Boolean(this.values.tableOf(e.a[0], null));
  }

  variable(v) {
    if (!v || v.fixed || this.values.tables.hooked.has(`L${v.order}`)) return false;
    if (this.seen.has(v)) return true;
    this.values.step(1 + v.defs.length);
    this.seen.add(v);
    // of a parameter only its function knows the value: when that is a part of what is looked at, so are the calls
    const isPart = v.role === 'param' && this.seen.has(v.F.node);
    if (v.role === 'param' && !isPart && !this.isGiven(v)) return false;
    if (!sourcesOf(v).every(e => this.expr(e)) || !v.defs.every(d => !d.e || d.F === v.F || this.everyCaller(d.e))) return false;
    // its uses are looked at together with its function, but not those of a function inside, which others can call
    return this.isTextVariable(v) || this.nodes(v.b).every(e => (isPart && this.places.get(e).f === v.F.node) || this.goes(e, v));
  }

  /** Is everything closed that a parameter gets from all who call its function? */
  isGiven(v) {
    const values = this.values.argument(v.F, v.paramIndex);
    return Boolean(values) && values.every(({ e, handler }) => !handler && (!e || this.expr(e)));
  }

  /** What a function leaves outside of itself comes from everybody who calls it, not only from the calls that are looked at. */
  everyCaller(e) {
    const own = new Set();
    let closed = true;
    walk([{ t: 'return', r: [e] }], {
      func: f => own.add(f),
      expr: x => {
        this.values.step();
        if (!closed || x.t !== 'local_') return;
        const v = this.values.facts.vars.get(x.b);
        if (own.has(v.F.node) || this.kept.has(v)) return;
        this.kept.add(v);
        closed = v.role === 'param' ? this.isGiven(v) : v.F.node === this.main || sourcesOf(v).every(y => this.everyCaller(y));
      },
    });
    return closed;
  }

  // ---- where a list goes ----
  /** Is everything closed that can get into the table that stands here, or into one of the tables in it? v: the variable that has it */
  goes(e, v) {
    const { p, f } = this.places.get(e), isOwn = v.F.node === f && (v.role === 'param' || this.isNew(v));
    const closed = x => this.expr(x) && (isOwn || this.everyCaller(x));
    // a table that every call of the function has: what it gives back must not contain it, because nobody follows it to all the callers
    const isShared = !isOwn && f !== this.main;
    this.values.step();
    switch (p.t) {
      case 'table': return !isShared && this.goes(p, v);
      case 'paren': case 'cast': return this.goes(p, v);
      case 'bin': return (p.op !== 'or' && p.op !== 'and') || this.goes(p, v);
      case 'ifexp': return e === p.c || this.goes(p, v);
      case 'un': case 'interp': case 'compound': case 'if': case 'while': case 'repeat': case 'fornum': return true;
      case 'index': {
        if (e === p.k) return true;
        const { p: s } = this.places.get(p);
        if (s.t === 'compound' && s.l === p) return closed(s.r) && closed(p.k);
        if (s.t === 'assign' && s.l.includes(p)) return this.assigned(s, p).every(closed) && closed(p.k);
        return this.isFlat(v) || this.goes(p, v);
      }
      case 'call': case 'method':
        if (p.e || e === p.f) return true; // a statement, or a function that is called
        if (!this.isReader(p) && !closed(p)) return false;
        return this.isText(p) || (this.isReader(p) && this.isFlat(v)) || this.goes(p, v);
      case 'local': return this.targets(p.vs.map(b => ({ t: 'local_', b })), p.r, e).every(x => this.expr(x));
      case 'assign': return p.l.includes(e) || this.targets(p.l, p.r, e).every(x => {
        const isField = x.t === 'index' && this.values.tables.globalOf(x) === null;
        return isField ? !isShared && this.expr(x.o) : this.expr(x);
      });
      case 'forin': return this.isFlat(v) || p.vs.every(b => this.variable(this.values.facts.vars.get(b)));
      case 'return': return isOwn && f !== this.main; // everybody who calls the function gets a list of his own
    }
    return false;
  }

  /** A function of the host that puts nothing into the list it gets. */
  isReader(call) {
    const { paths, tables } = this.values;
    if (call.t === 'method') return TEXT_METHODS.test(call.name) && !tables.methods.has(call.name);
    const name = paths.of(call.f) || '';
    return (READERS.has(name) || GIVES_TEXT.test(name)) && !/^(?:table\.sort$|buffer\.(?:write|copy|fill))/.test(name) && !tables.isReplaced(name);
  }

  /** The variables that get a value of the expression e in a list; the last call gives several. */
  targets(targets, list, e) {
    const k = list.indexOf(e);
    return targets.slice(k, k === list.length - 1 && isSeveral(e) ? undefined : k + 1);
  }

  /** What an assignment gives to one of its targets. */
  assigned(s, target) {
    const values = [];
    this.values.facts.values(s.l.length, s.r, (k, e) => { if (s.l[k] === target && e) values.push(e); });
    return values;
  }

  nodes(name) {
    if (!this.places) this.visit();
    const nodes = this.names.get(name) || [];
    this.values.step(nodes.length);
    return nodes;
  }

  visit() {
    this.places = new Map();
    const expr = (e, p, f) => {
      this.places.set(e, { p, f });
      const name = e.t === 'local_' ? e.b : this.values.tables.globalOf(e);
      if (name !== null) { if (this.names.has(name)) this.names.get(name).push(e); else this.names.set(name, [e]); }
      if (e.t === 'func') block(e.body, e); else eachSub(e, x => expr(x, e, f));
    };
    const block = (list, f) => list.forEach(s => {
      eachExpr(s, e => expr(e, s, f));
      eachBody(s, b => block(b, f));
    });
    block(this.main.body, this.main);
  }

  // ---- what kind of value it is ----
  /** Is it surely a value that nobody can put anything into, a text for example? */
  isText(e) {
    e = unparen(e);
    if (!e) return true;
    switch (e.t) {
      case 'nil': case 'true': case 'false': case 'num': case 'str': case 'interp': case 'un': case 'func': return true;
      case 'bin': return e.op === 'or' || e.op === 'and' ? this.isText(e.l) && this.isText(e.r) : true;
      case 'ifexp': return this.isText(e.a) && this.isText(e.b);
      case 'method': if (TEXT_METHODS.test(e.name) && !this.values.tables.methods.has(e.name)) return true; // falls through
      case 'call': return (e.t === 'call' && GIVES_TEXT.test(this.values.paths.of(e.f) || '')) || this.givesTexts(this.values.functionOf(e));
      case 'local_': case 'global': return this.isTextVariable(this.named(e));
      case 'index': return this.isFlat(this.named(e.o));
    }
    return false;
  }

  givesTexts(f) { return this.know(this.texts, f, () => f.rets.every(list => list.every(e => this.isText(e)))); }

  /** for _, part in ipairs(parts) gives texts when all the parts are some. */
  isTextVariable(v) {
    return this.know(this.texts, v, () => {
      if (v.role !== 'gen') return v.role !== 'param' && v.defs.every(({ e }) => this.isText(e));
      const [list] = v.loop.ex, name = list.t === 'call' ? this.values.paths.of(list.f) : null;
      if ((name === 'ipairs' || name === 'pairs') && list.a.length) return this.isFlat(this.named(list.a[0]));
      return name === 'string.gmatch' || (list.t === 'method' && list.name === 'gmatch' && this.isText(list));
    });
  }

  /** Is it a new list of the script, and not another name for one? */
  isNew(v) {
    return v.role === 'local' && v.defs.every(({ e }) => {
      e = unparen(e);
      return !e || e.t === 'table' || this.isText(e) || this.isNewList(e);
    });
  }

  isFlatValue(e) {
    e = unparen(e);
    if (!e || this.isText(e)) return true;
    if (e.t === 'local_' || e.t === 'global') return this.isFlat(this.named(e));
    return e.t === 'table' ? e.it.every(({ v }) => this.isText(v)) : this.isNewList(e);
  }

  /** ("a b"):split(" "), table.create(5) */
  isNewList(e) { return e.t === 'method' ? e.name === 'split' : e.t === 'call' && GIVES_LIST.test(this.values.paths.of(e.f) || ''); }

  /** Does the list only have texts and numbers, whatever is put into it? */
  isFlat(v) {
    return this.know(this.flat, v, () => {
      const given = v.role === 'param' ? this.values.argument(v.F, v.paramIndex) : this.isNew(v) && [];
      if (!given || ![...given, ...v.defs].every(({ e, handler }) => !handler && this.isFlatValue(e))) return false;
      return this.nodes(v.b).every(e => {
        const { p } = this.places.get(e);
        if (p.t === 'index') {
          const { p: s } = this.places.get(p);
          return e === p.k ? false : s.t !== 'assign' || !s.l.includes(p) || this.assigned(s, p).every(x => this.isText(x));
        }
        if (p.t === 'assign') return p.l.includes(e);
        if (p.t !== 'call' || p.e) return ['un', 'bin', 'return', 'if', 'while', 'repeat', 'forin'].includes(p.t) && p.op !== 'or' && p.op !== 'and';
        const name = this.values.paths.of(p.f) || '';
        return this.isReader(p) || /^(?:table\.sort$|buffer\.)/.test(name) || (name === 'table.insert' && this.isText(p.a[p.a.length - 1]));
      });
    });
  }

  /** The answer for a variable or function, no while it is looked for: a variable can get its own value. */
  know(answers, v, find) {
    if (!v || v.fixed) return false;
    if (!answers.has(v)) {
      this.values.step(1 + (v.defs || v.rets).length);
      answers.set(v, false);
      answers.set(v, find());
    }
    return answers.get(v);
  }
}

/** The expressions that give a variable its values. */
function sourcesOf({ defs, loop }) {
  return [...defs.map(d => d.e), ...(loop ? loop.ex || [loop.a, loop.b, loop.c] : [])].filter(Boolean);
}

module.exports = { Closed, PURE };
