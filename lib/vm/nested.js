'use strict';
/*
 * Protected programs inside of a program. An author can protect a script that was protected before, with a few statements in front of it for
 * example. The code of the outer program then holds the loader of another one: decompiled like everything else, or as it was if he kept it out
 * of the virtual machine, and at any place: as the last statement, in a function, in a branch.
 *
 *   takeOut(ast, { dialect, start, accept }) -> [{ name, program }]
 *     Looks for the calls that start such programs. A call of a global that exists nowhere else takes the place of each, and what only the
 *     loader needed goes. The outer program does not run for that. Without a program inside the tree stays what it was.
 *       start(source, data)   what load.js makes of a source, or null. data: the encoded texts in it, they tell the programs apart
 *       accept(loaded, data)  whatever stands for the program in the result, or null if it is of no use
 *   mayHoldLoader(main) -> can there be such a call in it? Most programs hold no encoded text at all.
 *   besideLoader(ast) -> { own, added, body }
 *     What a file has in it beside the first loader: statements of its own, and those that stand in front of the loader in a function which does
 *     nothing else, return (function(...) <statements> <loader> end)(...). Both are empty if there is no place where a program could start.
 *     body: the statements of the file without the functions around those in `added`
 *   placesIn(ast) -> Set of the names whose calls are still there
 *   putIn(ast, name, statements)
 *     Puts the statements of a program where its call stands, with the same meaning: what it returns, its arguments, its own variables.
 *
 * The source of a loader is one expression and the statements in front of it that it needs. How load() finds the program in it tells which
 * expression starts the program, and not a part of it or something around it:
 *   - `return <expression>(...)`: the program is the function that gets these arguments. So the expression is the program as a function,
 *     whether it is called at its place or passed on, as in pcall(<expression>).
 *   - `return <call>`, when the encoded text is an argument, as in run("LPH...", getfenv()). A call that hands `...` on is recognised as
 *     above. v1 to v12 call their programs without arguments: there it is the first function that an interpreter of these versions runs.
 */
const A = require('../dec/ast');
const { LIBRARY } = require('../dec/globals');
const { separateNames } = require('../dec/names');
const { walk, eachSub, eachExpr, eachBody, mapSub, mapExpr, declared, loopVars, duplicate, unshare, leaves, isConst, peakLocals } = require('../dec/scope');
const { print } = require('../lang/printer');
const { isLong, isMarked, holdsMarked, isSource, machinesOf, isLeftover } = require('./loaders');
const records = require('./records');

const LOCALS = 185; // as many as idioms.js allows in one function
const PLACE = 'program inside '; // no script can have a global of this name

// What a piece of code has in it. OTHER: names that a loader does not need, the interpreter in it left aside
const DATA = 1, MACHINE = 2, LOADS = 4, OTHER = 8;
const STARTS = MACHINE | LOADS;

const isVararg = list => list.length === 1 && list[0].t === 'vararg';
const isOpen = call => call.a.length > 0 && call.a[call.a.length - 1].t === 'vararg';
const isLoad = e => e.t === 'global' && (e.v === 'loadstring' || e.v === 'load');
const bare = e => { while (e.t === 'paren') e = e.e; return e; };

/** Turns a node into another one at its place. */
function become(node, other) {
  for (const key of Object.keys(node)) delete node[key];
  Object.assign(node, other);
}

/** Can a statement leave the block it stands in, or be the target of a jump? `break` in a loop of its own does not count. */
function jumps(s, inLoop = false) {
  if (s.t === 'return' || s.t === 'goto' || s.t === 'label') return true;
  if (s.t === 'break' || s.t === 'continue') return !inLoop;
  let found = false;
  eachBody(s, (body, role) => { found = found || body.some(x => jumps(x, inLoop || role === 'loop' || role === 'repeat')); });
  return found;
}

/** Takes away what stands behind `return` or `break`. The decompiler leaves such statements behind, and they are no Lua. */
function cutUnreachable(list) {
  const end = list.findIndex(s => leaves([s]));
  if (end >= 0 && !list.slice(end).some(s => s.t === 'label')) list.length = end + 1;
}

/**
 * The code of a loader in the form it had: `while true do ... if done then break end end` for `repeat ... until done`. That is how loaders write the
 * loop of their interpreter, and by that it is recognised; the decompiler makes the shorter form of it. Only for loops without `continue`,
 * which would skip the test.
 */
function asWritten(list) {
  const continues = body => body.some(s => {
    let found = s.t === 'continue';
    eachBody(s, (b, role) => { found = found || (role !== 'loop' && role !== 'repeat' && continues(b)); });
    return found;
  });
  walk(list, {
    block: cutUnreachable,
    stat: s => {
      if (s.t !== 'repeat' || continues(s.b)) return;
      cutUnreachable(s.b);
      become(s, A.sWhile(A.TRUE(), leaves(s.b) ? s.b : [...s.b, A.sIf([{ c: s.c, b: [A.sBreak()] }])]));
    },
  });
  return list;
}

/** Local variables that a statement uses and does not declare. */
function variablesIn(s) {
  const used = new Set(), own = new Set();
  walk([s], {
    expr: e => { if (e.t === 'local_') used.add(e.b); },
    stat: x => { declared(x).forEach(b => own.add(b)); loopVars(x).forEach(b => own.add(b)); },
    func: f => f.params.forEach(b => own.add(b)),
  });
  own.forEach(b => used.delete(b));
  return used;
}

class Search {
  constructor(main, { dialect, start, accept }) {
    Object.assign(this, { main, dialect, start, accept });
    this.machines = this.findMachines();
    this.sources = new Map(); // text -> is it a script?
    this.fronts = new Set(); // statements that loaders needed
    this.starts = []; // paths to the calls that were found
    this.found = [];
    this.learn();
  }

  run() {
    while (this.outerFirst());
    // every loader from v13 on ends with a call that hands `...` on, therefore those come first
    this.visit((call, path) => isOpen(call) && this.asCall(call, path));
    this.visit((call, path) => !isOpen(call) && this.asCall(call, path));
    this.visit((call, path, isValue) => this.asArgument(call, path) || (isValue && this.asValue(call, path)));
    this.dropFronts();
    return this.found;
  }

  // ---- facts ----

  findMachines() {
    const twin = duplicate(this.main);
    asWritten(twin.body);
    const found = new Set([...machinesOf(A.finish(twin))].map(f => f.id));
    return new Set(A.finish(this.main).funcs.filter(f => found.has(f.id)));
  }

  /** What the search knows about the tree. It changes with every program that is taken out. */
  learn() {
    this.contents = new Map(); // statement or function -> what is in it
    this.used = new Map(); // statement -> variables from outside of it
    this.places = new Map(); // variable -> { list, at } of its declaration
    this.assigned = new Set(); // variables that get another value later
    this.mentions = new Map(); // variable -> list of statements -> positions of those that use it
    walk(this.main.body, {
      block: list => list.forEach((s, at) => {
        for (const b of declared(s)) this.places.set(b, { list, at });
        for (const b of this.variablesOf(s)) {
          if (!this.mentions.has(b)) this.mentions.set(b, new Map());
          const lists = this.mentions.get(b);
          if (lists.has(list)) lists.get(list).push(at); else lists.set(list, [at]);
        }
        if (s.t === 'assign') for (const l of s.l) if (l.t === 'local_') this.assigned.add(l.b);
        if (s.t === 'compound' && s.l.t === 'local_') this.assigned.add(s.l.b);
      }),
    });
    this.group();
  }

  /** Statements and the variables they share form groups. A loader can only be where an encoded text is in the group. */
  group() {
    const up = new Map(), withData = new Set();
    const find = b => {
      let root = b;
      while (up.has(root)) root = up.get(root);
      while (b !== root) { const next = up.get(b); up.set(b, root); b = next; }
      return root;
    };
    const constants = new Set(); // variables that only stand for an encoded text
    walk(this.main.body, { stat: s => { if (this.ofStatement(s) & DATA) declared(s).filter(b => this.isAlias(b)).forEach(b => constants.add(b)); } });
    walk(this.main.body, {
      stat: s => {
        const variables = [...declared(s), ...this.variablesOf(s)], shared = variables.filter(b => !this.isAlias(b)).map(find);
        shared.forEach(b => { if (find(b) !== find(shared[0])) up.set(find(b), find(shared[0])); });
        if (shared.length && (this.ofStatement(s) & DATA || variables.some(b => constants.has(b)))) withData.add(shared[0]);
      },
    });
    const roots = new Set([...withData].map(find));
    this.isNear = b => constants.has(b) || roots.has(find(b));
  }

  ofExpr(e) {
    if (e.t === 'str') return this.isProgram(e.v) ? DATA : 0;
    if (e.t === 'global') return isLoad(e) ? LOADS : LIBRARY.has(e.v) ? 0 : OTHER;
    if (e.t === 'func') {
      if (!this.contents.has(e)) {
        const inside = this.ofList(e.body) | (this.machines.has(e) ? MACHINE : 0);
        this.contents.set(e, inside & MACHINE ? inside & ~OTHER : inside);
      }
      return this.contents.get(e);
    }
    let r = 0;
    eachSub(e, x => { r |= this.ofExpr(x); });
    return r;
  }
  ofStatement(s) {
    if (!this.contents.has(s)) {
      let r = 0;
      eachExpr(s, e => { r |= this.ofExpr(e); });
      eachBody(s, body => { r |= this.ofList(body); });
      this.contents.set(s, r);
    }
    return this.contents.get(s);
  }
  ofList(list) { return list.reduce((r, s) => r | this.ofStatement(s), 0); }

  /** Is a text an encoded program? One that is a script itself stays a text: whoever passes it to loadstring wants to see it as one. */
  isProgram(text) {
    if (isMarked(text)) return true;
    if (!isLong(text)) return false;
    if (!this.sources.has(text)) this.sources.set(text, isSource(text));
    return !this.sources.get(text);
  }

  variablesOf(s) {
    if (!this.used.has(s)) this.used.set(s, variablesIn(s));
    return this.used.get(s);
  }

  /** Another name for something that stays the same: a constant, a function of the host. What is done with it does not change the variable. */
  isAlias(b) {
    const place = this.places.get(b);
    if (!place || this.assigned.has(b)) return false;
    const s = place.list[place.at];
    if (s.t !== 'local' || s.r.length !== s.vs.length) return false;
    const e = s.r[s.vs.indexOf(b)];
    return isConst(e) || e.t === 'global' || (e.t === 'index' && e.o.t === 'global' && isConst(e.k));
  }

  /**
   * The statements in front of a place that an expression there needs: the declarations of its variables and everything that works on these.
   * null if the expression may have another value every time: one of them is a parameter, or a variable from outside of the function or loop
   * around the place that does not keep its value.
   * `path`: [{ list, at, again }], the statements around the place from the outside inwards; again: the list is the body of a function or loop
   */
  frontOf(e, path) {
    const chosen = new Set(), seen = new Set(), todo = [...variablesIn(A.sReturn([e]))];
    const choose = s => {
      if (chosen.has(s)) return;
      chosen.add(s);
      todo.push(...this.variablesOf(s));
    };
    while (todo.length) {
      const b = todo.pop();
      if (seen.has(b)) continue;
      seen.add(b);
      const place = this.places.get(b), level = place ? path.findIndex(step => step.list === place.list) : -1;
      if (level < 0 || place.at >= path[level].at) return null;
      if (this.assigned.has(b) && path.slice(level + 1).some(step => step.again)) return null;
      choose(place.list[place.at]);
      if (this.isAlias(b)) continue;
      path.slice(level).forEach(({ list, at }, i) => {
        for (const k of (this.mentions.get(b) || new Map()).get(list) || []) if (k < at && (i || k > place.at)) choose(list[k]);
      });
    }
    return path.flatMap(({ list, at }) => list.slice(0, at)).filter(s => chosen.has(s));
  }

  // ---- places ----

  /**
   * A loader can have another one in its source, in a function that was kept out of the virtual machine. That one belongs to its program, so the outer
   * one has to be found before it: it has an encoded text and an interpreter beside those of the places inside. Other code around loaders has none.
   */
  outerFirst() {
    if (this.partsOf(this.main.body).texts.size < 2) return false;
    const places = [], isPart = (a, b) => a.size > 0 && a.size < b.size && [...a].every(x => b.has(x));
    this.visit((call, path) => {
      const front = isOpen(call) && (this.frontOf(call, path) || this.frontOf(call.t === 'call' ? call.f : call.o, path));
      if (front) places.push({ call, path, ...this.partsOf([...front, A.sCall(call)]) });
      return false;
    });
    const outer = places.filter(({ texts, machines }) => {
      const inner = places.filter(place => isPart(place.texts, texts)), hasMore = (own, key) => [...own].some(x => !inner.some(place => place[key].has(x)));
      return inner.length > 0 && hasMore(texts, 'texts') && hasMore(machines, 'machines');
    });
    return outer.sort((a, b) => b.texts.size - a.texts.size).some(({ call, path }) => this.asCall(call, path));
  }

  /** The nodes in some statements that make a loader: encoded texts and interpreters. */
  partsOf(list) {
    const texts = new Set(), machines = new Set();
    walk(list, {
      expr: e => { if (e.t === 'str' && this.isProgram(e.v)) texts.add(e); },
      func: f => { if (this.machines.has(f)) machines.add(f); },
    });
    return { texts, machines };
  }

  /**
   * f(call, path, isValue) for every call that may have to do with an encoded text. Those in the functions and blocks of a statement come before
   * those of the statement itself, inner ones before outer ones. f says whether it has found a program. isValue: something is done with the result
   */
  visit(f, list = this.main.body, path = [], again = false) {
    for (let at = 0; at < list.length; at++) {
      const s = list[at], here = [...path, { list, at, again }];
      if (!(this.ofStatement(s) & DATA) && ![...this.variablesOf(s)].some(this.isNear)) continue;
      let calls = [];
      const functions = e => { if (e.t === 'func') this.visit(f, e.body, here, true); else eachSub(e, functions); };
      const collect = () => {
        calls = [];
        const look = (e, isValue) => {
          if (e.t === 'func') return;
          eachSub(e, (x, role) => look(x, e.t === 'paren' ? isValue : role !== 'f'));
          if (e.t === 'call' || e.t === 'method') calls.push({ call: e, isValue });
        };
        eachExpr(s, e => look(e, s.t !== 'call'));
      };
      eachBody(s, (body, role) => this.visit(f, body, here, role === 'loop' || role === 'repeat'));
      eachExpr(s, functions);
      collect();
      for (const { call } of [...calls]) {
        const now = calls.find(c => c.call === call);
        if (now && f(call, here, now.isValue)) collect(); // calls inside of a loader are gone with it
      }
    }
  }

  /** Does this call start a program? */
  asCall(call, path) {
    const callee = call.t === 'call' ? call.f : call.o, front = this.frontOf(callee, path);
    if (!front) return false;
    const inside = this.ofExpr(callee) | this.ofList(front);
    if (!(inside & STARTS)) return false;
    // the arguments of a function that stands there belong to the loader: (function(band, bxor, ...) ... end)(bit32.band, bit32.bxor, ...)
    if (inside & DATA && bare(callee).t !== 'func') {
      const passing = call.t === 'call' ? A.call(call.f, [A.vararg()]) : A.method(call.o, call.name, [A.vararg()]);
      if (this.attempt(call, path, front, passing, { args: call.a })) return true;
    }
    if (!isOpen(call)) return false;
    const all = this.frontOf(call, path);
    if (!all || !((this.ofExpr(call) | this.ofList(all)) & DATA)) return false;
    return this.attempt(call, path, all, call, { args: [A.vararg()] });
  }

  /** Does it start the program that is one of its arguments, without any for the program itself? */
  asArgument(call, path) {
    const front = isOpen(call) ? null : this.frontOf(call, path);
    if (!front || !this.isLoader(call, front)) return false;
    return this.attempt(call, path, front, call, { args: [], proves: ({ main, given }) => records.fits(main) && !given });
  }

  /** Is its result a program? */
  asValue(call, path) {
    const front = this.frontOf(call, path);
    return Boolean(front) && this.isLoader(call, front) && this.attempt(call, path, front, A.call(call, [A.vararg()]), { isFunction: true });
  }

  isLoader(e, front) {
    const inside = this.ofExpr(e) | this.ofList(front);
    return Boolean(inside & STARTS) && Boolean(inside & DATA);
  }

  /**
   * Is `expression` the start of a program? Then the call becomes one with the arguments `args`, or a function that has it in it.
   * proves(loaded): is it certain, although the program did not get the arguments of the source?
   */
  attempt(call, path, front, expression, { args = [A.vararg()], isFunction = false, proves = () => true }) {
    if (this.ofList(front) & OTHER) return false; // it depends on more than the code
    const body = duplicate(A.func([], true, [...front, A.sReturn([expression])])), texts = new Set();
    let isPure = true, loads = false, isEmptied = false;
    walk(body.body, {
      block: list => list.splice(0, list.length, ...list.filter(s => s.t !== 'comment')),
      expr: e => {
        if (e.t === 'str' && this.isProgram(e.v)) texts.add(e.v);
        if (isLoad(e)) loads = true;
        if (e.t === 'global' && !LIBRARY.has(e.v)) isPure = false;
        if (e.t === 'global' && e.v.startsWith(PLACE)) isEmptied = true;
      },
    });
    if (isEmptied) return false; // another program was in it, and could be found because this one cannot be started
    asWritten(body.body);
    const marked = [...texts].filter(isMarked);
    // v7 to v9 pack their interpreter into a text without a mark. An author can do that, too, so this is only tried when it cannot do any harm.
    if (!marked.length && !(loads && isPure)) return false;
    separateNames(body);
    const data = marked.length ? marked : [...texts], loaded = this.start(print(body, { dialect: this.dialect, oneLine: true }), data);
    if (!loaded || !(marked.length || loaded.stages.some(holdsMarked)) || !proves(loaded)) return false;
    const program = this.accept(loaded, data);
    if (!program) return false;
    const isDeaf = loaded.given === 0 && args.every(e => isConst(e) || e.t === 'local_' || e.t === 'vararg'); // the program does not get its arguments
    const name = PLACE + (this.found.length + 1), start = A.call(A.global(name), isDeaf ? [] : args);
    become(call, isFunction ? A.func([], true, [A.sReturn([start])]) : start);
    this.found.push({ name, program });
    this.starts.push(path);
    if (!loaded.touched) front.forEach(s => this.fronts.add(s)); // others may use what a loader has set
    this.learn();
    return true;
  }

  // ---- what is left of a loader ----

  /**
   * Statements that only the loaders needed go. Those stay whose variables are used by others, or which do something that can be noticed: loaders
   * need the libraries and nothing else, so `if key ~= "abc" then return end` was written by the author.
   */
  dropFronts() {
    if (!this.fronts.size) return;
    const needed = new Set(), left = new Set(this.fronts);
    const uses = e => { if (e.t === 'local_') needed.add(e.b); else if (e.t === 'func') others(e.body); else eachSub(e, uses); };
    const others = list => list.forEach(s => {
      if (this.fronts.has(s)) return;
      eachExpr(s, uses);
      eachBody(s, others);
    });
    others(this.main.body);
    for (let again = true; again;) {
      again = false;
      for (const s of left) {
        if (!this.isNeeded(s, needed)) continue;
        left.delete(s);
        [...declared(s), ...this.variablesOf(s)].forEach(b => needed.add(b));
        again = true;
      }
    }
    // and what nobody needed at all
    this.fronts = left;
    others(this.main.body);
    for (const s of this.starts.flatMap(path => path.flatMap(({ list, at }) => list.slice(0, at)))) if (isLeftover(s) && !declared(s).some(b => needed.has(b))) left.add(s);
    walk(this.main.body, { block: list => list.splice(0, list.length, ...list.filter(s => !left.has(s))) });
  }

  isNeeded(s, needed) {
    if (declared(s).some(b => needed.has(b)) || jumps(s)) return true;
    let noticed = false;
    walk([s], { expr: e => { if (e.t === 'global' && e.v.startsWith(PLACE)) noticed = true; } });
    if (s.t === 'localfunc') return noticed;
    // it may change the value of a variable, a table for example
    if (!(s.t === 'local' && s.r.every(e => isConst(e) || e.t === 'func')) && [...this.variablesOf(s)].some(b => needed.has(b) && !this.isAlias(b))) return true;
    const statement = x => {
      if (x.t === 'assign' && x.l.some(l => l.t === 'global')) noticed = true;
      eachBody(x, body => body.forEach(statement));
    };
    statement(s);
    return noticed;
  }
}

function mayHoldLoader(main) {
  let marked = false, data = false, loads = false;
  walk(main.body, {
    expr: e => {
      if (e.t === 'str' && isLong(e.v)) data = true;
      if (e.t === 'str' && isMarked(e.v)) marked = true;
      if (isLoad(e)) loads = true;
    },
  });
  return marked || (data && loads);
}

// ---- files that are not only a loader ---------------------------------------------------------------------------------------------------------------

/** Thrown by the first attempt, when nobody wants to start anything. */
class Place { constructor(search, call, path, front) { Object.assign(this, { search, call, path, front }); } }

class FirstPlace extends Search {
  /** Here a script in a text is an encoded program like others: the file may do nothing but start it. */
  isProgram(text) { return isMarked(text) || isLong(text); }

  attempt(call, path, front) { throw new Place(this, call, path, front); }

  find() {
    try {
      this.run();
      return null;
    } catch (place) {
      if (!(place instanceof Place)) throw place;
      return place;
    }
  }
}

/** Is a statement nothing but this call? `return f(...)`, `f(...)` */
const isOnly = (s, isCall) => (s.t === 'return' ? s.r.length === 1 && isCall(bare(s.r[0])) : s.t === 'call' && isCall(s.e));
/** (function(...) <list> end)(...) */
const isWrapper = list => e => e.t === 'call' && isVararg(e.a) && bare(e.f).t === 'func' && !bare(e.f).params.length && bare(e.f).body === list;

function besideLoader(ast) {
  const main = ast.main || ast, own = [], added = [], place = mayHoldLoader(main) ? new FirstPlace(duplicate(main), {}).find() : null;
  if (place === null) return { own, added, body: main.body };
  const { call, path, front, search } = place;
  let others = own, depth = 0;
  for (let level = 0; level < path.length; level++) {
    const { list, at } = path[level], s = list[at], next = path[level + 1];
    const beside = list.filter(x => x !== s && !isLeftover(x) && (!front.includes(x) || search.ofStatement(x) & OTHER));
    others.push(...beside);
    if (beside.length) depth = level;
    if (next && s.t === 'do') continue;
    if (!isOnly(s, next ? isWrapper(next.list) : e => e === call)) {
      own.push(s);
      break;
    }
    others = added;
  }
  for (let level = depth; level > 0; level--) path[level - 1].list.splice(path[level - 1].at, 1, ...path[level].list);
  return { own, added, body: path[0].list };
}

function takeOut(ast, options) {
  const main = ast.main || ast;
  if (!mayHoldLoader(main)) return [];
  unshare(main);
  const copy = duplicate(main), found = new Search(copy, options).run();
  if (found.length) Object.assign(main, copy);
  return found;
}

// ---- putting programs in ----------------------------------------------------------------------------------------------------------------------------

function placesIn(ast) {
  const found = new Set();
  walk((ast.main || ast).body, { expr: e => { if (e.t === 'global' && e.v.startsWith(PLACE)) found.add(e.v); } });
  return found;
}

/** Does code outside of the functions in it use `...`? */
function usesVararg(list) {
  let found = false;
  const expr = e => { if (e.t === 'vararg') found = true; else eachSub(e, expr); };
  const block = body => body.forEach(s => { eachExpr(s, expr); eachBody(s, block); });
  block(list);
  return found;
}

/** The return statements of a body, without those of the functions in it. */
function returnsOf(list) {
  return list.flatMap(s => {
    const found = s.t === 'return' ? [s] : [];
    eachBody(s, body => found.push(...returnsOf(body)));
    return found;
  });
}

function putIn(ast, name, statements) {
  const main = ast.main || ast, isPlace = e => e.t === 'call' && e.f.t === 'global' && e.f.v === name;
  const passes = usesVararg(statements), returns = returnsOf(statements);

  // (function(...) return program(...) end)(a, b) is program(a, b)
  const unwrap = e => {
    if (e.t === 'func') { unwrapAll(e.body); return e; }
    mapSub(e, unwrap);
    if (e.t !== 'call') return e;
    const f = bare(e.f);
    if (f.t !== 'func' || f.params.length || f.body.length !== 1 || f.body[0].t !== 'return' || f.body[0].r.length !== 1) return e;
    const [start] = f.body[0].r;
    return isPlace(start) && (f.va ? isVararg(start.a) : !start.a.length && !e.a.length) ? A.call(start.f, e.a) : e;
  };
  const unwrapAll = list => list.forEach(s => {
    mapExpr(s, unwrap);
    eachBody(s, unwrapAll);
  });
  unwrapAll(main.body);

  /** Does the program find the same `...` when its statements stand there? */
  const hasArguments = ({ a }) => isVararg(a) || (!passes && a.every(e => isConst(e) || e.t === 'local_' || e.t === 'vararg'));
  /** What can stand in the place of a statement that does nothing but start the program, or null. ends: the function ends behind it */
  const inPlace = (s, ends) => {
    if (s.t === 'return' && s.r.length === 1 && isPlace(s.r[0]) && hasArguments(s.r[0])) return ends || leaves(statements) ? statements : [...statements, A.sReturn([])];
    if (s.t !== 'call' || !isPlace(s.e) || !hasArguments(s.e)) return null;
    if (ends && returns.every(({ r }) => !r.length)) return statements;
    return returns.length ? null : [A.sDo(statements)];
  };
  const asFunction = e => (isPlace(e) ? A.call(A.paren(A.func([], true, statements)), e.a) : mapSub(e, asFunction));
  /** isBody: the list is all of the function f */
  const block = (list, f, isBody) => list.some((s, at) => {
    const instead = inPlace(s, isBody && at === list.length - 1);
    if (instead) {
      list.splice(at, 1, ...instead);
      if (peakLocals(f) <= LOCALS) return true;
      list.splice(at, instead.length, s);
    }
    let found = false;
    const inside = e => { if (isPlace(e)) found = true; else if (e.t === 'func') found = found || block(e.body, e, true); else eachSub(e, inside); };
    eachExpr(s, inside);
    mapExpr(s, asFunction);
    eachBody(s, body => { found = found || block(body, f, false); });
    return found;
  });
  block(main.body, main, true);
}

module.exports = { takeOut, mayHoldLoader, besideLoader, placesIn, putIn, Search };
