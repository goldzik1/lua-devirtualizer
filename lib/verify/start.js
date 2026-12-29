'use strict';
// Where the program of a protected script begins, and what is not behaviour of a program that it starts.
//
// The loader and the protection prologue act in the same host as the program: they create objects, connect handlers and wait. None of that
// is behaviour of the program. As in vm/bootstrap.js, the original is called with an argument of our own, which only the first function of
// the program and those in front of it get to see. Whether such a function is the program or a prologue that will decrypt it does not have
// to be decided here: the recording starts again with every one whose code did not exist before.
//
// The program can start others that are protected as well (vm/nested.js), and hand the argument on to them. Nothing starts again there, because
// what has happened until then is behaviour of the program. Instead cause() knows from the functions that are running what an event belongs to:
//   - A loader has done its work when one of its interpreter functions is called from outside. That is the program or a prologue.
//   - A prologue ends with `return script(...)`: the program is the one interpreter function it calls directly with the arguments it got.
//   - What the program makes belongs to the program, and so does a function of the loader that it calls. Everything else is protection.
// A result can still hold such a loader. It is a script of its own (`isInside`): there is no beginning to look for, only loaders inside. The same goes
// for originals that have more in them than the loader of one program, and for those of v1 to v12, which have no prologue and do not hand on their
// arguments.
const E = require('./exec');
const RT = require('../rt/runtime');
const { eachSub, eachExpr, eachBody, walk } = require('../dec/scope');
const { Watcher, interpreters, isPrologue } = require('../vm/bootstrap');
const { isData, isMarked } = require('../vm/loaders');
const { besideLoader } = require('../vm/nested');
const { recordInterpreters } = require('../vm/records/shape');

const { X, frameFunction } = E;

/**
 * The loaders in a chunk: the innermost expressions with an encoded program, a text that `isProgram(text)` accepts, and something that can run it,
 * which is `starts(e)`. One that stands inside of another one comes first. `known`: those that were found already
 */
function loadersIn(ast, starts, isProgram, known = []) {
  const found = [];
  const visit = e => {
    const it = { hasData: e.t === 'str' && isProgram(e.v), isOpen: starts(e), isTaken: false };
    const add = x => { it.hasData = it.hasData || x.hasData; it.isOpen = it.isOpen || x.isOpen; it.isTaken = it.isTaken || x.isTaken; };
    if (e.t === 'func') block(e.body, add);
    else eachSub(e, x => add(visit(x)));
    if (known.includes(e)) return { isTaken: true };
    if (!it.hasData || !it.isOpen || it.isTaken) return it;
    found.push(e);
    return { hasData: false, isOpen: false, isTaken: false };
  };
  const block = (list, add) => list.forEach(s => {
    eachExpr(s, e => add(visit(e)));
    eachBody(s, body => block(body, add));
  });
  visit(ast.main);
  return [...found, ...known];
}

const isCompiler = e => e.t === 'global' && (e.v === 'loadstring' || e.v === 'load');
/**
 * Is a text beside loadstring a packed interpreter? Many scripts load a library and have a long text somewhere as well, and are no loaders: credits,
 * an address, a token, a picture in base64.
 */
const isPacked = text => isMarked(text) || (text.length >= 1000 && !/\s|^\w+:|^[\w+/=-]*$/.test(text));
/** Every loader in a chunk with these interpreters */
const allLoadersIn = (ast, machines) =>
  loadersIn(ast, isCompiler, isPacked, loadersIn(ast, f => machines.has(f), text => isData(text) && text.length > 'LPH:'.length));
/** (function(...) ... end)(...), or that function alone: the form of old loaders, which do nothing but unpack */
const isFunction = e => e.t === 'func' || (e.t === 'paren' && isFunction(e.e)) || (e.t === 'call' && isFunction(e.f));

/** Is a script one of v1 to v12? Single interpreters of later versions can look like theirs. */
function isOldScript(ast, machines) {
  const old = new Set(recordInterpreters(ast).flatMap(({ node, runner }) => [node, runner]));
  return old.size > 0 && [...machines].every(f => old.has(f));
}

/** Is a script only the loader of one program? */
function isOneProgram(ast) {
  const { own, added } = besideLoader(ast);
  return !own.length && !added.length;
}

class Loader {
  /** `outer`: the loader that compiles it, when it is the second stage of that one */
  constructor(e, outer) {
    this.outer = outer;
    this.isOld = isFunction(e);
    this.hasStarted = false; // was its program or the prologue of it seen to start?
    // the causes of events
    this.program = { loader: this, isProtection: false, isShown: true };
    this.protection = { loader: this, isProtection: true, isShown: false };
    this.text = { loader: this, isProtection: true, isShown: true }; // the function of an old loader: somebody can have added statements to it
  }

  starts() {
    this.hasStarted = true;
    if (this.outer !== null) this.outer.starts();
  }
}

/**
 * Calls visit(f) for the functions that are running in a thread and in those that have resumed it, the innermost first, until it returns true.
 * Returns the last thread. `skipped`: number of functions that are left out. Only the first function of a thread counts when an error has ended it.
 */
function eachRunning(thread, visit, skipped = 0) {
  for (let th = thread, n = skipped; ; th = th.from, n = 0) {
    const [frames, top] = th === X.th ? [X.fr, X.ci] : [th.frames, th.status === 'dead' ? Math.min(1, th.ci) : th.ci];
    for (let i = top - n; i > 0; i--) if (visit(frameFunction(frames[i]))) return th;
    if (!th.from) return th;
  }
}

const isSameList = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

class StartMarker extends Watcher {
  constructor(host, isInside) {
    super(host, RT.runtimeOf(RT.mkGlobals('roblox')).R);
    this.isInside = isInside;
    this.parts = new Map(); // function of a loader -> { loader, isMachine, isCompiled }; isMachine: it is an interpreter, isCompiled: by the loader
    this.facts = new WeakMap(); // value of such a function -> see made(); looked up with about()
    this.outer = undefined; // loader of the script itself
    this.causes = new Map(); // event -> what has caused it, if that is a protection
    host.marker = this;
  }

  instrument(ast, name) {
    const machines = new Set(interpreters(ast)), loaders = allLoadersIn(ast, machines);
    const by = this.innermost(), outer = by !== null && !by.isProgram ? by.loader : null;
    if (!this.chunks.size && !this.isInside) this.isInside = isOldScript(ast, machines) || !isOneProgram(ast);
    const add = (e, part) => walk([{ t: 'return', r: [e] }], {
      func: f => { if (!this.parts.has(f)) this.parts.set(f, { ...part, isMachine: machines.has(f) }); },
    });
    // the only one in front of the program is that of the script itself, which entered() is enough for
    if (this.isInside || this.prologue !== null || loaders.length > 1) for (const e of loaders) add(e, { loader: new Loader(e, outer), isCompiled: false });
    // an interpreter without a program: a loader compiles it when it runs
    if (outer !== null && [...machines].some(f => !this.parts.has(f))) add(ast.main, { loader: outer, isCompiled: true });
    const isWatched = ast.funcs.some(f => this.parts.has(f));
    if (this.isInside && !isWatched) return undefined;
    const probe = super.instrument(ast, name);
    if (!isWatched) return probe;
    for (const f of machines) if (this.parts.has(f)) this.watch(f);
    return { ...probe, made: f => this.made(f) };
  }

  /** A call in front of everything else, because a hook does not get all of `...` (codegen.js). */
  watch(f) {
    const begins = (...args) => { this.begins(frameFunction(X.fr[X.ci - 1]), args); return []; };
    const args = [...f.params.map(b => ({ t: 'local_', b })), ...(f.va ? [{ t: 'vararg' }] : [])];
    f.body.unshift({ t: 'call', e: { t: 'call', p: f.p, f: { t: 'js', v: E.native('begins', begins) }, a: args } });
  }

  /** A function was made. If it is one of a loader: does it belong to its program? */
  made(f) {
    const part = this.parts.get(f.node);
    if (part === undefined) return f;
    const by = this.innermost(), isPiece = by === null || by.loader !== part.loader; // of the loader, before it runs
    this.facts.set(f.gen || f, { ...part, isPiece, isProgram: !isPiece && by.isProgram, args: null }); // args: those of a prologue
    return f;
  }

  /** What made() has found out about a function. A clone of it (clonefunction) shares its body. */
  about(f) { return f ? this.facts.get(f.gen || f) : undefined; }

  /** The function of a loader that is running; for one outside of the interpreters, the interpreter function that needs it. null: none is */
  innermost() {
    let first = null, machine = null;
    if (this.parts.size) eachRunning(X.th, f => {
      const known = this.about(f);
      if (known === undefined || (first !== null && known.loader !== first.loader)) return false;
      first = first || known;
      if (known.isMachine) machine = known;
      return known.isMachine;
    });
    return machine || first;
  }

  /** An interpreter function of a loader begins. Above its frame there is only that of watch(). */
  begins(f, args) {
    const it = this.about(f), caller = this.about(frameFunction(X.fr[X.ci - 2]));
    if (it.isProgram) return;
    if (caller !== undefined && caller.loader === it.loader && caller.args !== null) it.isProgram = isSameList(args, caller.args);
    else if (this.isCalledFromOutside(it)) {
      it.loader.starts();
      if (isPrologue(f)) it.args = args;
      else it.isProgram = true;
    }
  }

  isCalledFromOutside({ loader, isCompiled }) {
    let isOutside = false, isAtWork = false; // isAtWork: the loader is, or another function of the interpreter
    eachRunning(X.th, f => {
      const below = this.about(f);
      if (below === undefined || below.loader !== loader) isOutside = isOutside || f.node !== undefined;
      else if (below.isMachine || (below.isPiece && (isCompiled || !loader.isOld))) isAtWork = true;
      else if (below.isPiece) isOutside = true; // some old loaders start the program themselves, and have no checks
      return isAtWork;
    }, 2);
    return isOutside && !isAtWork;
  }

  /** What causes the things that a thread does now: null for the script itself, else one of the causes of a loader. */
  cause(thread = X.th) {
    if (!this.parts.size) return null;
    const programs = new Set(), open = new Map(); // open: functions of a loader that are running, which its program may have called
    let protection = null;
    const { cause: origin } = eachRunning(thread, f => {
      const known = this.about(f);
      if (known === undefined || known.loader === this.outer || programs.has(known.loader)) return false;
      const { loader, isMachine, isCompiled, isProgram } = known;
      if (isProgram) {
        programs.add(loader);
        open.delete(loader);
      } else if (isMachine) protection = loader.protection;
      else if (isCompiled || !loader.isOld) open.set(loader, loader.protection);
      else if (!open.has(loader)) open.set(loader, loader.text);
      return protection !== null;
    });
    if (protection !== null) return protection;
    for (const [loader, cause] of open) if (origin !== loader.program) return cause;
    if (origin !== null && origin.isProtection && !programs.has(origin.loader)) return origin;
    const [loader] = programs;
    return loader === undefined ? origin : loader.program;
  }

  isProtection(thread) {
    const cause = this.cause(thread);
    return cause !== null && cause.isProtection;
  }

  recorded(event, thread) {
    const cause = this.cause(thread);
    if (cause !== null && !cause.isShown) this.causes.set(event, cause);
  }

  /** Are there loaders, and was the program of each seen to start? */
  isKnown() {
    const loaders = [...this.parts.values()].map(({ loader }) => loader);
    return loaders.length > 0 && loaders.every(({ hasStarted }) => hasStarted);
  }

  /** Does what this causes belong to a protection? A loader whose program was not seen to start is one that is not known: all of it counts. */
  isLeftOut(cause) { return cause !== null && !cause.isShown && cause.loader.hasStarted; }

  isBehaviour(event) { return !this.isLeftOut(this.causes.get(event) || null); }

  /** A function of an interpreter was called with our argument. */
  entered(f) {
    if (this.isInside) return;
    const { loader } = this.parts.get(f.node) || {};
    if (this.prologue !== null && (loader !== this.outer || f === this.prologue || this.isOld(f))) return;
    this.outer = loader;
    this.prologue = null;
    super.entered(f); // remembers which code exists by now
    this.host.programStarts();
  }
}

module.exports = { StartMarker };
