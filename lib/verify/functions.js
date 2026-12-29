'use strict';
// Compares a protected script with its deobfuscated version function by function.
//
//   const { compareFunctions, report } = require('./lib/verify/functions');
//   const r = await compareFunctions(original, output, { host: 'roblox', world: 0 });
//   r.ran, r.same
//   console.log(report(r));
//
// A trace (trace.js) shows what is reached from the main script: handlers, callbacks, functions the script calls itself. The rest waits for a
// button or a message that never comes in a mock host. So here both scripts run as usual first, and then every function they have created is
// called with made-up arguments, several times with different ones, and so are the functions these calls create. What a function of the output
// does has to be what some function of the original does.
//
// What this cannot tell for certain:
//   - Functions keep what earlier calls have changed (`enabled = not enabled`), and the original has more functions to call than the output:
//     those of the protection. A difference is therefore a place to look at, and one of them can cause others behind it.
//   - Calls are cut off after a number of steps and are compared as far as both got. A table that a function fills in many steps may be complete in
//     the output only, and then those that read it differ. More steps help (callSteps).
//   - The names of the output say nothing here, and neither does the order in which functions are created. The report has their number.
const v8 = require('v8');
const E = require('./exec');
const { align } = require('./align');
const { isolated, parallel } = require('./isolate');
const { neutral } = require('./neutral');
const { trace, format, QUIET } = require('./trace');
const { sidesOf } = require('./compare');
const { isBadLoop } = require('./diff');
const { instructionTables } = require('../vm/bootstrap');
const { unitOf } = require('../vm/pe/analyse');
const { LuaTable } = E;

const DEFAULTS = {
  calls: 1, time: 60, // rounds and seconds of the usual run
  callSteps: 1e6, // budget of one call in the original
  faster: 25, // how much less the output needs for the same
  budget: 100, // seconds for all calls of one side
  most: 150000, // functions of one side
};
const LIMITS = { seconds: 240, memory: 4096 }; // of a process
const CALL = { maxEvents: 300, waits: 2, maxReads: Infinity };
const LATER = 5000; // virtual time of every call: what waits for a pause since the last click has waited long enough
const FULL = 0.8; // share of the memory after which no more functions are called
// So many functions of one kind are called: a script can make thousands in a loop. It is the same number on both sides, because what they count is
// compared as well.
const OF_A_KIND = 20;
const LONGEST = 600; // characters of an event

// ---- calling the functions of one script (in a process of its own) ----------------------------------------------------------------------

const table = (list, fields = {}) => {
  const t = LuaTable.from(list);
  for (const [k, v] of Object.entries(fields)) t.set(k, v);
  return t;
};
/** What a function is called with. The last set is empty. */
const ARGUMENTS = [
  host => [1, 2, 3, 4, 5, 6, 7, 8].map(i => host.unknown(`arg${i}`)),
  () => [3, 2, 5, 1, 0.5, 7],
  () => ['text', 'b', '1', 'x', 'y', 'z'],
  () => [table([4, 5, 6], { name: 'n' }), table(['a', 'b']), table([], { x: 1 }), 2, table([])],
  host => [host.unknown('arg1'), 2, 'text', true, table([1]), host.unknown('arg6')],
  () => [],
];

/** Whether f was declared in front of the protected program, as a statement of the file: the output has it, too. The loader is called on the spot. */
function isInFront({ node }) {
  const isIt = s => (s.t === 'localfunc' ? s.f === node : (s.t === 'local' || s.t === 'assign') && s.r.includes(node));
  return Boolean(node.parent) && !node.parent.parent && node.parent.body.some(isIt);
}

/** The functions a script has created, in this order. The list grows while they are called. */
class Registry {
  constructor(host, most) {
    Object.assign(this, { host, most });
    this.list = [];
    this.start = null; // of the program, see StartMarker
    this.met = new Set(); // main functions of the files and texts the functions so far come from
    this.own = new Set(); // those from before the start: the program and its interpreter
    this.tried = new Map(); // node or list of instructions -> number of functions
    this.machines = new Set(); // nodes of functions that run instructions, among the first `seen` of the list
    this.seen = 0;
    this.hasMain = false;
    host.onFunction = f => this.add(f);
  }

  /** What a script loads from a text is the same on both sides and is not called. */
  add(f) {
    const { starting, loading, prologue, marker } = this.host;
    if (marker.isInside) { // no beginning to look for: the output, or an original that is more than the loader of one program
      const { isCompiled } = marker.parts.get(f.node) || {};
      if (!this.hasMain) this.hasMain = true;
      else if (!loading && (f.node.chunk === 'Script' || isCompiled)) this.keep(f);
      return;
    }
    let main = f.node;
    while (main.parent) main = main.parent;
    if (prologue !== this.start) { // everything before was the protection
      this.start = prologue;
      this.own = new Set(this.met);
      const inFront = this.list.filter(isInFront);
      this.list.length = 0;
      this.list.push(...inFront);
    }
    this.met.add(main);
    if (starting ? isInFront(f) : !loading && this.own.has(main)) this.keep(f);
  }

  keep(f) { if (this.list.length < this.most) this.list.push(f); }

  /** Whether f is to be called: not when enough of its kind were, and not when a loader made it for itself. */
  isWanted(f) {
    const { marker } = this.host, known = marker.facts.get(f);
    if (known !== undefined && known.loader !== marker.outer && !known.isProgram) return false;
    let kind = f.node;
    if (this.isMachine(f)) {
      if (this.isInVM(f)) return false;
      [kind = f] = instructionTables(f); // functions the VM makes from the same code share them
    }
    const n = (this.tried.get(kind) || 0) + 1;
    this.tried.set(kind, n);
    return n <= OF_A_KIND;
  }

  /** Does it run instructions of the protected program? The author can have an interpreter as well. */
  isMachine(f) {
    const { marker } = this.host;
    return (!marker.isInside || marker.parts.has(f.node)) && unitOf(f.node).isVM;
  }

  /** Is it only a part of a function of the program, made for one call of it? To call it later, with other arguments, damages the interpreter. */
  isInVM({ node }) {
    for (; this.seen < this.list.length; this.seen++) { // the function around it may come later: that of the main function is older than the list
      const other = this.list[this.seen];
      if (this.isMachine(other)) this.machines.add(other.node);
    }
    for (let f = node.parent; f; f = f.parent) if (this.machines.has(f)) return true;
    return false;
  }
}

/** Names of objects the script made: those that are older than the calls keep their numbers, the others are counted within one call. */
class Names {
  constructor(host) {
    this.old = new Map(host.serials());
    this.now = new Map();
  }

  restart() { this.now.clear(); }

  show(text) {
    return text.replace(/\b([A-Z]\w*)#(\d+)/g, (name, type, n) => {
      if (Number(n) <= (this.old.get(type) || 0)) return name;
      if (!this.now.has(name)) this.now.set(name, `${type}#new${this.now.size + 1}`);
      return this.now.get(name);
    }).replace(/\)#\d+/g, ')#'); // results of something unknown are counted over all calls
  }
}

/** One call of a function: { cut: why it ended early or '', events: [text] } */
function callOnce(host, f, makeArguments, names) {
  host.forget();
  names.restart();
  Object.assign(host, { now: LATER, stopped: '' });
  const args = makeArguments(host), thread = host.newThread(f, '');
  host.slice(() => {
    const r = host.resume(thread, args, true);
    if (r.ok && !r.yielded) host.record('return', '', r.vals);
    const tables = args.filter(v => v instanceof LuaTable);
    if (tables.length) host.record('set', 'arguments', tables);
  });
  host.drain();
  const events = host.events.filter(e => !QUIET.has(e.kind) && host.marker.isBehaviour(e));
  return { cut: host.stopped, events: events.map(e => names.show(neutral(format(e))).slice(0, LONGEST)) };
}

/**
 * Runs a script and calls its functions. -> { failed } or { status, created, cut, old, texts, behaviours, functions, seconds }
 *   created     number of functions; cut: why not all of them were called, or ''
 *   old         how many objects of each class there were before the calls
 *   behaviours  [[{ cut, events: [index of the text] }]]: what a function does in its calls; functions: [{ line, params, does: index }]
 */
function callFunctions(source, options) {
  const { callSteps, budget, most, ...rest } = options, started = Date.now(), secondsUsed = () => (Date.now() - started) / 1000;
  let host, registry;
  const { status, stopped } = trace(source, rest, h => {
    host = h;
    registry = new Registry(h, most);
  });
  if (status === 'failed' || status === 'unreadable') return { failed: stopped };

  Object.assign(host.options, CALL, { sliceSteps: callSteps });
  Object.assign(host, { left: Infinity, deadline: Infinity });
  const names = new Names(host), texts = new Map(), behaviours = new Map(), functions = [], began = secondsUsed();
  const indexIn = (map, key) => { if (!map.has(key)) map.set(key, map.size); return map.get(key); };
  let cut = '';
  for (const f of registry.list) {
    if (!registry.isWanted(f)) continue;
    if (secondsUsed() - began > budget) cut = 'time limit';
    else if (functions.length % 64 === 0) {
      const { used_heap_size: used, heap_size_limit: limit } = v8.getHeapStatistics();
      if (used > FULL * limit) cut = 'memory limit';
    }
    if (cut) break;
    const does = ARGUMENTS.map(make => callOnce(host, f, make, names)).map(({ cut: why, events }) => ({ cut: why, events: events.map(e => indexIn(texts, e)) }));
    functions.push({ line: f.node.line || 0, params: f.node.params.length, does: indexIn(behaviours, JSON.stringify(does)) });
  }
  if (!cut && registry.list.length >= most) cut = `more than ${most} functions`;
  return {
    status, created: registry.list.length, cut, old: [...names.old].sort(), texts: [...texts.keys()], behaviours: [...behaviours.keys()].map(b => JSON.parse(b)),
    functions, seconds: secondsUsed(),
  };
}

// ---- comparing two scripts ------------------------------------------------------------------------------------------------------------------

/** The functions of both sides with behaviours that can be compared: equal ones are one object, and so are equal texts one string. */
function unify(original, output) {
  // objects have the same numbers when both sides made equally many of them before the calls
  const isSame = JSON.stringify(original.old) === JSON.stringify(output.old), show = text => (isSame ? text : text.replace(/\b([A-Z]\w*)#\d+/g, '$1#'));
  const all = new Map();
  return [original, output].map(side => {
    const texts = side.texts.map(show);
    const behaviours = side.behaviours.map(calls => {
      const plain = calls.map(({ cut, events }) => ({ cut, events: events.map(i => texts[i]) })), key = JSON.stringify(plain);
      if (!all.has(key)) all.set(key, plain);
      return all.get(key);
    });
    return side.functions.map(f => ({ ...f, does: behaviours[f.does] }));
  });
}

/** Index of the first event in which a call of the original and one of the output differ, -1 if there is none. */
function differsAt(a, b) {
  const n = Math.min(a.events.length, b.events.length);
  for (let i = 0; i < n; i++) if (a.events[i] !== b.events[i] && !isBadLoop(a.events[i], b.events[i])) return i;
  if (a.events.length === b.events.length) return -1;
  return (a.events.length < b.events.length ? a : b).cut ? -1 : n;
}
const agree = (a, b) => a === b || a.every((call, i) => differsAt(call, b[i]) < 0);

/**
 * Finds a function of the original for each of the output. -> { pairs: Map: index in the output -> index in the original, moved, open }
 *   moved  how many were found out of order: functions that are created by the calls come in another order when the original has more to call
 *   open   [{ index, from, to }]: the others, with the place in the original where their neighbours are
 *   A function behind the last one the original got to in its time is no difference. `late` is the number of those.
 */
function pairUp(original, output, isCut) {
  const pairs = new Map(), taken = new Set(), take = (i, j) => { pairs.set(j, i); taken.add(i); };
  // what only one side does would only be in the way of the alignment
  const shared = (list, other) => {
    const known = new Set(other.map(f => f.does));
    return [...list.keys()].filter(i => known.has(list[i].does));
  };
  const [a, b] = [shared(original, output), shared(output, original)];
  const found = align(a.map(i => original[i].does), b.map(j => output[j].does)).map(([i, j]) => [a[i], b[j]]);
  for (const [i, j] of found) take(i, j);

  let open = [], [i0, j0] = [0, 0];
  for (const [i, j] of [...found, [original.length, output.length]]) {
    for (let from = i0; j0 < j; j0++) {
      let k = from;
      while (k < i && !agree(original[k].does, output[j0].does)) k++;
      if (k < i) {
        take(k, j0);
        from = k + 1;
      } else open.push({ index: j0, from: i0, to: i });
    }
    [i0, j0] = [i + 1, j + 1];
  }

  let moved = 0;
  const rest = new Map(); // behaviour -> functions of the original nobody has taken
  original.forEach((f, i) => { if (!taken.has(i)) rest.set(f.does, [...rest.get(f.does) || [], i]); });
  const elsewhere = [
    ({ index }) => (rest.get(output[index].does) || []).find(i => !taken.has(i)),
    ({ index }) => { for (const [does, list] of rest) if (agree(does, output[index].does)) { const i = list.find(x => !taken.has(x)); if (i !== undefined) return i; } },
  ];
  for (const find of elsewhere) open = open.filter(o => {
    const i = find(o);
    if (i !== undefined) {
      take(i, o.index);
      moved++;
    }
    return i === undefined;
  });
  const isLate = ({ to }) => isCut && to === original.length;
  return { pairs, taken, moved, open: open.filter(o => !isLate(o)), late: open.filter(isLate).length };
}

/** Length of the text two strings begin with. */
function commonStart(x, y) {
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}
/** How much two calls have in common, 0 - 1: events in front of the first difference, and how far that begins with the same text. */
function likeness(a, b) {
  const at = differsAt(a, b);
  if (at < 0) return 1;
  const [x, y] = [a.events[at] || '', b.events[at] || ''];
  return (at + commonStart(x, y) / Math.max(x.length, y.length)) / Math.max(a.events.length, b.events.length);
}

/** The function of the original that is most like function `does` of the output: { calls: in how many of them both do the same, does } or null. */
function nearest(original, taken, { from, to }, does) {
  let best = null, most = -1;
  for (let i = from; i < to; i++) {
    if (taken.has(i)) continue;
    const alike = does.map((call, k) => likeness(original[i].does[k], call)), calls = alike.filter(x => x === 1).length;
    const score = calls + alike.reduce((sum, x) => sum + x, 0) / (does.length + 1);
    if (score > most) [best, most] = [{ calls, does: original[i].does }, score];
  }
  return best;
}

/** Compares the results of callFunctions(). */
function matchFunctions(original, output) {
  const [a, b] = unify(original, output), { pairs, taken, moved, open, late } = pairUp(a, b, original.cut);
  const lines = new Map(); // line of the output -> { line, functions, nearest: null | { calls, call, before, original, output } }
  for (const place of open) {
    const { line, does } = b[place.index], partner = nearest(a, taken, place, does), known = lines.get(line);
    const difference = known || { line, functions: 0, nearest: null };
    lines.set(line, difference);
    difference.functions++;
    if (!partner || (difference.nearest && difference.nearest.calls >= partner.calls)) continue;
    const call = does.findIndex((c, k) => differsAt(partner.does[k], c) >= 0), [x, y] = [partner.does[call], does[call]], at = differsAt(x, y);
    const show = side => side.events[at] ?? `nothing more${side.cut ? ` (${side.cut})` : ''}`;
    difference.nearest = { calls: partner.calls, call, before: y.events.slice(Math.max(0, at - 2), at), original: show(x), output: show(y) };
  }
  const cut = original.cut || output.cut;
  return { ran: true, same: open.length === 0, matched: pairs.size, moved, late, different: open.length, cut, differences: [...lines.values()].sort((p, q) => p.line - q.line) };
}

/** Runs both scripts, see at the top. options: host, world, seconds, memory, sandbox and those of DEFAULTS. */
async function compareFunctions(file, output, options = {}) {
  const { seconds = LIMITS.seconds, memory = LIMITS.memory, sandbox, faster, ...rest } = { host: 'roblox', ...DEFAULTS, ...options };
  const { original, forOriginal, forOutput } = sidesOf(file, output, rest);
  const run = (source, o) => isolated(__filename, 'callFunctions', [source, o], { seconds, memory, sandbox });
  const [a, b] = await parallel([() => run(original, forOriginal), () => run(output, { ...forOutput, callSteps: rest.callSteps / faster })], 2);
  const failed = [['original', a], ['output', b]].find(([, r]) => r.failed);
  if (failed) return { ran: false, same: false, why: `the ${failed[0]} did not run: ${failed[1].failed}` };
  if (!b.created) return { ran: false, same: false, why: 'the output has created no function when it ends' };
  const count = ({ created, functions, seconds: used, cut }) => ({ created, called: functions.length, seconds: used, cut });
  return { ...matchFunctions(a, b), original: count(a), output: count(b) };
}

/** Text of a result: numbers, then the lines of the output with a difference. */
function report(r, { limit = 10, width = 220 } = {}) {
  if (!r.ran) return `not compared: ${r.why}`;
  const short = (s, from = 0) => `${from ? '...' : ''}${s.slice(from, from + width)}${s.length > from + width ? '...' : ''}`;
  const side = ({ created, called, cut }) => `${called} of ${created} functions called${cut ? ` (${cut})` : ''}`;
  const lines = [`original: ${side(r.original)}`, `output:   ${side(r.output)}`];
  const numbers = `${r.matched} of ${r.output.called} functions do what one of the original does`, moved = r.moved ? `, ${r.moved} in another order` : '';
  lines.push(`${r.same ? 'same' : 'different'}: ${numbers}${moved}${r.late ? `, ${r.late} were not reached in the original` : ''}`);
  for (const { line, functions, nearest: n } of r.differences.slice(0, limit)) {
    lines.push('', `line ${line} of the output${functions > 1 ? `, ${functions} functions` : ''}: ${n ? `the nearest one agrees in ${n.calls} of ${ARGUMENTS.length} calls` : 'nothing like it'}`);
    if (!n) continue;
    const start = commonStart(n.original, n.output), from = start < width / 2 ? 0 : start - 40; // the difference has to be in what is shown
    lines.push(`  call ${n.call + 1}:`, ...n.before.map(e => `      ${short(e)}`), `  - ${short(n.original, from)}`, `  + ${short(n.output, from)}`);
  }
  if (r.differences.length > limit) lines.push('', `... ${r.differences.length - limit} more lines`);
  return lines.join('\n');
}

module.exports = { compareFunctions, callFunctions, matchFunctions, report };
