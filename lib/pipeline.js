'use strict';
// One protected script, start to finish: load -> partial evaluation -> IR -> decompiler -> clean-up -> names -> source text.
// A file can hold several programs and unprotected statements beside them (vm/parts.js): they go through this one by one up to the clean-up,
// and so do protected programs inside of them (inside.js). A protected script in a text of a program goes all the way, like a file of its own.
// When the statements around a loader are not protected, they are the outer program.
// lib/cli/worker.js runs this inside a worker thread with a large stack; everything here is synchronous.

const { until, leaving, isLate, timeLeft, TimeLimit } = require('./rt/clock');
const { load, hostsFor, likeliestFirst } = require('./vm/load');
const { readSource, versionOf } = require('./vm/source');
const { partsOf, join } = require('./vm/parts');
const { placesIn, putIn } = require('./vm/nested');
const { isEnvironment, onlyTextOf } = require('./vm/texts');
const { isProtectedSource } = require('./vm/loaders');
const { exportProgram } = require('./vm/lift');
const { hostOf, namesOfProgram, namesOfSource, asksFor } = require('./vm/hosts');
const { decompile } = require('./dec');
const { func, sComment, devirtualizerError, finish: finishTree } = require('./dec/ast');
const { removeProtection } = require('./dec/cleanup');
const { duplicate, walk, isConst } = require('./dec/scope');
const { improve } = require('./dec/idioms');
const { renameLocals, separateNames } = require('./dec/names');
const { DIALECT_OF_HOST } = require('./lang/dialects');
const { parse } = require('./lang/parser');
const { print, comment } = require('./lang/printer');
const { problemOf } = require('./check');
const { Inside } = require('./inside');
const { internalError } = require('./bugs');

const DEFAULTS = { dialect: 'auto', keepProtection: false, rename: true, budgetMs: 240000, onProgress: () => {} };
// When somebody waits for the result (options.until), a phase leaves this share of the time it finds to the ones behind it, at most that many seconds.
// What it does not get done becomes a gap, or stays the way it was.
const RESERVED = { load: [0.2, 180], evaluate: [0.4, 20], decompile: [0.4, 12], cleanup: [0.5, 8], idioms: [0.5, 6], names: [0.5, 5] };
const LATE = /^time limit|\b(the time was up|no time left)\b/; // in the reasons for a gap

class Stopwatch {
  /** onPhase(name) is called when a phase begins */
  constructor(onPhase) {
    this.onPhase = onPhase;
    this.ms = {};
    this.inner = 0; // time of the phases inside of the current one, they do not count twice
    this.started = process.hrtime.bigint();
  }

  /** behind: number of programs that still have to go through the same phase */
  run(name, work, behind = 0) {
    this.onPhase(name);
    const start = process.hrtime.bigint(), before = this.inner, [share, seconds] = RESERVED[name] || [0, 0];
    this.inner = 0;
    try {
      return until(Date.now() + timeLeft() / (behind + 1), () => leaving(share, seconds * 1000, work));
    } finally {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      this.ms[name] = (this.ms[name] || 0) + ms - this.inner;
      this.inner = before + ms;
    }
  }

  total() {
    return Number(process.hrtime.bigint() - this.started) / 1e6;
  }
}

/** The program's functions, counted the way a user cares about: his own code separately from the protection's. */
function countFunctions(program) {
  const counts = { functions: 0, complete: 0, protection: 0, failures: [] };
  for (const fn of Object.values(program.fns)) {
    if (fn.kind === 'protection') {
      counts.protection++;
      continue;
    }
    counts.functions++;
    if (fn.complete) counts.complete++;
    else for (const failure of fn.failures) counts.failures.push({ fn: fn.id, block: failure.block, msg: failure.msg });
  }
  return counts;
}

/** The counts for something that stands in the report as one function with a gap. */
const oneGap = msg => ({ functions: 1, complete: 0, protection: 0, failures: [{ fn: 'main', block: null, msg }] });

/** A script without any code: its main function does nothing but return. */
function isEmpty(program) {
  const main = program.fns[program.main];
  const idle = block => !block.stmts.length && (block.term.t === 'goto' || (block.term.t === 'return' && !block.term.e.length));
  return Boolean(main && main.complete && main.blocks && Object.values(main.blocks).every(idle));
}

/** The reader should know that the result does more than the file it was made from. */
function correction({ corrected, repaired }) {
  const notes = [];
  if (repaired) notes.push(`-- The protected file is damaged: ${repaired}. This is the result for the script without the damage.`);
  if (corrected) {
    const places = corrected === 1 ? 'in one place' : `in ${corrected} places`;
    notes.push(`-- No host can load the protected script: Luraph left out the parentheses of ("text"):find(...) ${places}. They are back in this result.`);
  }
  return notes.length ? `${notes.join('\n')}\n\n` : '';
}

/** What the head of the result says about protected programs inside of the script. */
function insideLines(inside = []) {
  const missing = inside.filter(({ error }) => error), found = inside.length - missing.length;
  const lines = missing.map(({ error }) => `A protected script inside of this one could not be recovered, its loader is still there: ${error}`);
  if (found === 1) lines.push('There was a protected script inside of this one. It is recovered, a comment marks its place.');
  if (found > 1) lines.push(`There were ${found} protected scripts inside of this one. They are recovered, comments mark their places.`);
  return lines;
}

function header(report) {
  if (report.empty) return '-- The protected script contains no code: its main function returns at once.\n';
  if (!report.incomplete) return insideLines(report.inside).map(line => `-- ${line}\n`).join('');
  if ((report.virtualised && !report.functions) || report.unreached) {
    const lines = ['Only the protection code was recovered, the program itself was not reached.'];
    if (report.unreached) lines.push(report.unreached);
    if (report.conversation) {
      lines.push('Before that it made these requests (the mock host answers them, nothing is sent) and showed these messages:');
      lines.push(...report.conversation);
    }
    return `${comment(lines.join('\n')).join('\n')}\n\n`;
  }
  const lines = report.problem ? [`There is a problem with this result: ${report.problem}`] : [], gaps = gapsIn(report);
  if (gaps) lines.push(`${gaps} of ${report.functions} functions could not be recovered completely; the gaps are marked with error("devirtualizer: ...")`);
  return `${comment([...lines, ...insideLines(report.inside)].join('\n')).join('\n')}\n\n`; // the text of an error can have several lines
}

/** Functions with gaps in the result. A program inside that is missing counts as one, but there is no gap: its loader is there. */
const gapsIn = ({ functions, complete, inside = [] }) => functions - complete - inside.filter(({ error }) => error).length;

/** Statements from the loader of a protected program: they run before it, and the reader has to see where they end. */
function introduced(note, list) {
  const statements = list.map(s => ({ ...s }));
  statements[statements.length - 1].endsParagraph = true;
  return [sComment(note), ...statements];
}

/** Errors while a script is read or started get a report as well: the version is known even if nothing else is. */
function reporting(work) {
  try {
    return work();
  } catch (error) {
    error.report = { version: error.version || null, ...(error.attempts ? { attempts: error.attempts } : {}) };
    throw error;
  }
}

/** Evaluates a program that was loaded: what a part of the script knows about it. */
function evaluate(loaded, budgetMs, { opts, watch, behind = 0 }) {
  const onFunction = functions => opts.onProgress({ phase: 'evaluate', functions });
  const program = watch.run('evaluate', () => exportProgram(loaded, { budgetMs: Math.max(1, budgetMs), onFunction }), behind);
  return { program, profile: loaded.profile, left: loaded.left || [], added: loaded.added, counts: countFunctions(program), virtualised: true };
}

/** Does the result have what a statement in front of the loader does? load.js tells which globals are set, and which calls load something else. */
function isTold(s, { added = [] }) {
  const isGlobal = e => e.t === 'global' || (e.t === 'index' && isEnvironment(e.o));
  return added.some(({ p }) => p === s.p) || (s.t === 'assign' && s.l.every(isGlobal) && s.r.every(e => isConst(e) || e.t === 'global'));
}

/** A file that does nothing but start a protected script in a text, loadstring("...")(), is that script. */
function unpacked(input) {
  const text = onlyTextOf(input.ast);
  if (text === null || !isProtectedSource(text)) return input;
  return unpacked({ ...input, source: text, ast: parse(text), version: input.version || versionOf(text) });
}

/**
 * Loads and evaluates the parts of a file (vm/parts.js) one after the other: part.program becomes the IR of a program, part.ast the code of
 * everything that needs no decompiler, part.counts what is known about the functions.
 *   part.isCode  statements that nobody protected, with protected programs in them: part.ast has the statements, part.inside the programs
 *   part.isCut   there are such statements, but nothing was found in them. They are missing, what they start is there.
 * names: what the script reads from its host is added to it; inside: see inside.js; limits: see load.js; budget(): ms for the evaluator
 * @returns {{parts: object[], host: string, possible: string[]}} host: the one that could start it; possible: those that know the syntax of its
 *   loader
 */
function evaluateParts(input, { names, inside, report, opts, watch, limits, budget }) {
  // a part can be such a script as well; one with statements of its own beside its program stays in its text
  const unpackedPart = part => {
    const script = part.protected ? unpacked(part) : part;
    if (script === part || partsOf(script).length > 1) return part;
    const { own, added } = inside.beside(script.ast);
    return own.length || added.length ? part : script;
  };
  const parts = watch.run('load', () => reporting(() => partsOf(input).map(unpackedPart))), programs = parts.filter(part => part.protected);
  let host = null, possible, behind = programs.length;
  // a program that is missing next to others counts as a function with a gap
  const missing = (part, reason) => {
    part.counts = oneGap(reason);
    part.ast = parse('');
    part.ast.main.body = devirtualizerError(`a protected program of this file is missing here: ${reason}`);
  };
  /** Takes the programs out of the statements around them. false: none can be recovered that way */
  const takeOut = (part, body = part.ast.main.body) => {
    const fitting = hostsFor(part.ast), code = { ast: func([], true, body) };
    const found = fitting.length ? inside.searchFile(code, DIALECT_OF_HOST[likeliestFirst(fitting, part.ast)[0]]) : null;
    if (found === null) return false;
    if (!host) [host, possible] = [found, fitting];
    namesOfSource(finishTree(code.ast)).forEach(name => names.add(name));
    Object.assign(part, code, { isCode: true, virtualised: true });
    return true;
  };
  const start = part => {
    try {
      return watch.run('load', () => reporting(() => load(null, { input: part, limits })), behind);
    } catch (error) {
      if (part.rest.added.length && takeOut(part, part.rest.body)) return null;
      part.failed = true;
      if (!error.expected || programs.every(p => p.failed)) throw error; // nothing of the file can be recovered
      missing(part, error.message);
      return null;
    }
  };
  const notReached = loaded => {
    report.unreached = loaded.unreached;
    if (loaded.conversation.length) report.conversation = loaded.conversation;
  };
  for (const part of programs) part.rest = inside.beside(part.ast);
  // Statements of the author can stand between the programs, and start one of them more than once: then the order of the file is that of the
  // result. And a script in a text gets everything that is done for a file that way, while load() sees only what the statements around it do.
  const whole = { ...input, protected: true };
  if (programs.some(({ rest, ast }) => rest.own.length || inside.hasScript(ast)) && takeOut(whole)) return { parts: [whole], host, possible };
  if (programs.length > 1) report.programs = programs.length;
  for (const part of parts) {
    if (part.protected) behind--;
    const fitting = hostsFor(part.ast), loaded = part.protected ? start(part) : { plain: part.source };
    if (!loaded) continue;
    if (part.protected) {
      const { own, added, body } = part.rest, isAll = added.every(s => isTold(s, loaded));
      if (!isAll && takeOut(part, body)) continue;
      const isAlone = isAll && !own.length && !(loaded.printed && !loaded.unreached); // no loader prints anything
      Object.assign(part, { isCut: !isAlone, added: loaded.added });
    }
    if (loaded.plain) {
      // only the header or the loader was Luraph's, or the code stands beside the program: there is no VM to remove, it just gets formatted
      if (part.protected) part.ast = watch.run('parse', () => parse(loaded.plain, { dialect: DIALECT_OF_HOST[loaded.profile] }));
      namesOfSource(part.ast).forEach(name => names.add(name));
    } else if (loaded.unreached && programs.length > 1) {
      missing(part, loaded.unreached);
    } else if (loaded.unreached && !opts.keepProtection) {
      // evaluating the prologue would only show what the clean-up removes, and can take minutes: the output says why the program is missing
      const msg = `only protection code was found, not the program itself: ${loaded.unreached}`;
      notReached(loaded);
      part.counts = { functions: 0, complete: 0, protection: 1, failures: [{ fn: 'main', block: null, msg }] };
      part.ast = parse('');
      part.virtualised = true;
    } else {
      Object.assign(part, evaluate(loaded, budget(), { opts, watch, behind }));
      namesOfProgram(part.program).forEach(name => names.add(name));
      const { counts } = part;
      // why the program behind a prologue was not reached: then only the prologue is there, which is protection code and nothing else
      if (loaded.unreached) notReached(loaded);
      if (!counts.functions || loaded.unreached) {
        const msg = ['only protection code was found, not the program itself', loaded.unreached].filter(Boolean).join(': ');
        counts.failures.push({ fn: String(part.program.main), block: null, msg });
      }
      if (!counts.functions && programs.length > 1) counts.functions++;
    }
    if (part.protected && !host) [host, possible] = [loaded.profile, fitting];
  }
  return { parts, host: host || 'roblox', possible };
}

/** Functions whose only gaps were in code that is gone are complete. `closed`: their ids */
function closeGaps({ counts }, closed) {
  const ids = new Set(closed);
  counts.complete += ids.size;
  counts.failures = counts.failures.filter(failure => !ids.has(failure.fn));
}

/** A function that the decompiler could not write because of a bug or in time is a gap like those the evaluator leaves, and so are the ones inside. */
function addGap(report, { counts, program: { fns } }, error, lost) {
  const isBug = !(error instanceof TimeLimit);
  counts.failures.push({ fn: lost.id, block: null, msg: isBug ? internalError(error) : error.message });
  if (isBug) report.stack = report.stack || error.stack;
  const isInside = fn => fn === lost || (Boolean(fns[fn.parent]) && isInside(fns[fn.parent]));
  for (const fn of Object.values(fns)) {
    if (!fn.complete || !isInside(fn)) continue;
    fn.complete = false;
    if (fn.kind !== 'protection') counts.complete--;
  }
}

/** Does this code name a global, or could it look for it with a text, as in getfenv()[name]? */
const asksIn = (ast, name) => {
  let found = false;
  walk((ast.main || ast).body, { expr: e => { if ((e.t === 'str' || e.t === 'global') && e.v === name) found = true; } });
  return found;
};

/** The statements of a part with those of its loader. around: the code that this program was inside of */
function statementsOf({ ast, program, added, left = [] }, around = null) {
  const { body } = ast.main || ast, needed = left.filter(({ name }) => asksFor(program, name) || (around !== null && asksIn(around, name)));
  if (needed.length) body.unshift(...introduced('the loader of the protected script leaves this for the program:', needed.map(({ statement }) => statement)));
  if (added) body.unshift(...introduced('added to the loader of the protected script by somebody, runs before the program:', added));
  return body;
}

/** The parts of a file as one script. */
function joinParts(parts) {
  const bodies = parts.map(part => ({ body: statementsOf(part), isProgram: part.protected }));
  return parts.length === 1 ? parts[0].ast : { main: { t: 'func', params: [], va: true, body: join(bodies) } };
}

/** The programs that the report about a script from a text counts: the script itself, if it is protected, and those inside of it. */
function programsIn({ functions, complete, inside = [] }) {
  const own = { functions, complete };
  for (const { functions: n = 1, complete: m = 0 } of inside) {
    own.functions -= n;
    own.complete -= m;
  }
  return own.functions ? [own, ...inside] : inside;
}

/**
 * @param {object} input { source, ast, version, corrected, repaired } of the script, see vm/source.js
 * @param {object} job opts, watch: options and stopwatch of the file; outer, limits: for a script in a text of another one, the report about that
 *   one and the limits for load.js
 * @returns {{text: string, report: object, isUseless: boolean}} isUseless: no host can load the text, or something of the script is not in it
 */
function recover(input, { opts, watch, outer = null, limits }) {
  input = watch.run('load', () => unpacked(input));
  const { corrected, repaired } = input, msLeft = () => Math.min(opts.budgetMs - watch.total(), timeLeft()), names = new Set();
  const report = { version: input.version || null, profile: null, dialect: null, virtualised: false, functions: 0, complete: 0, protection: 0, failures: [] };
  if (corrected) report.corrected = corrected;
  if (repaired) report.repaired = repaired;

  let wasLate = false;
  const leftOut = new Map(); // work -> why a part of it was left out: that makes the result harder to read, but not wrong
  const leaveOut = work => error => {
    const isBug = !(error instanceof TimeLimit);
    if (!leftOut.has(work)) leftOut.set(work, `a part of the ${work} was left out${isBug ? `, ${internalError(error)}` : ''}`);
    if (isBug) report.stack = report.stack || error.stack; else wasLate = true;
  };
  const write = (part, behind) => {
    part.lost = [];
    part.ast = watch.run('decompile', () => decompile(part.program, { dialect: report.dialect, onError: (error, fn) => part.lost.push({ error, fn }) }), behind);
  };
  const inside = new Inside({
    watch, write, timeLeft: msLeft, onError: leaveOut('search for protected scripts inside'),
    recover: (script, time) => recover(script, { opts, watch, outer: report, limits: time }),
    evaluate: loaded => {
      const part = evaluate(loaded, msLeft(), { opts, watch });
      if (!part.counts.complete) return ['only its protection code was found', ...part.counts.failures.map(({ msg }) => msg)].slice(0, 2).join(': ');
      namesOfProgram(part.program).forEach(name => names.add(name));
      return part;
    },
  });
  // the budget is meant for the evaluator; a script in a text gets what is left of it after everything that was done before
  const budget = outer ? msLeft : () => opts.budgetMs - (watch.ms.evaluate || 0);
  const { parts, host, possible } = evaluateParts(input, { names, inside, report, opts, watch, limits, budget });
  report.virtualised = parts.some(part => part.virtualised);
  const chooseHost = () => {
    report.profile = hostOf(names, (outer && outer.profile) || host, possible);
    report.dialect = opts.dialect === 'auto' ? DIALECT_OF_HOST[report.profile] || 'luau' : opts.dialect;
    return report.dialect;
  };
  const behind = part => parts.slice(parts.indexOf(part) + 1).filter(p => p.program).length;
  const open = dialect => {
    inside.begin();
    for (const part of parts) {
      if (part.program) write(part, behind(part));
      if (part.program || part.isCode) inside.search(part, dialect);
    }
  };
  const first = chooseHost();
  open(first);
  if (chooseHost() !== first) open(report.dialect); // the names in a program inside tell that it is another host, with another syntax

  const finished = new Set(); // programs inside, they count once
  const clean = (part, others) => {
    part.lost.forEach(({ error, fn }) => addGap(report, part, error, fn));
    closeGaps(part, part.gone || []);
    if (!opts.keepProtection) {
      const removed = watch.run('cleanup', () => removeProtection(part.ast, { dialect: report.dialect, profile: report.profile, onError: leaveOut('clean-up') }), others);
      report.removed = (report.removed || []).concat(removed);
      closeGaps(part, removed.flatMap(({ gaps }) => gaps || []));
    }
    inside.read(part);
  };
  const finish = (part, others) => {
    if (part.program) clean(part, others);
    const places = placesIn(part.ast); // others were in code that never runs
    for (const { name, program } of part.inside.filter(x => places.has(x.name))) {
      const isNew = !finished.has(program);
      finished.add(program);
      if (isNew) {
        finish(program);
        program.statements = [sComment('a protected script of its own stood here:'), ...statementsOf(program, part.ast)];
      }
      putIn(part.ast, name, isNew ? program.statements : duplicate({ t: 'do', b: program.statements }).b);
    }
  };
  for (const part of parts) if (part.program || part.isCode) finish(part, behind(part));
  if (report.virtualised) report.empty = parts.every(part => part.program && isEmpty(part.program));
  const ast = joinParts(parts);
  const { profile, dialect } = report;

  // when there is nothing but protection code the report says already what is missing
  const isReached = !report.unreached && parts.some(({ counts }) => !counts || counts.functions > 0);
  const missing = isReached ? inside.missing(ast) : [], all = [...parts, ...finished], texts = inside.reports();
  const added = [...all.map(part => (part.added || []).length), ...texts.map(text => text.added || 0)].reduce((a, b) => a + b, 0);
  if (added) report.added = added;
  const found = [...finished].map(({ counts: { functions, complete } }) => ({ functions, complete }));
  found.push(...texts.flatMap(programsIn), ...missing.map(error => ({ error })));
  if (found.length) report.inside = found;
  const lost = missing.map(reason => oneGap(`a protected program inside of this one is missing: ${reason}`));
  for (const { functions, complete, protection, failures } of [...all.flatMap(part => part.counts || []), ...texts, ...lost]) {
    report.functions += functions;
    report.complete += complete;
    report.protection += protection;
    report.failures.push(...failures);
  }
  for (const { removed, stack } of texts) {
    if (removed) report.removed = (report.removed || []).concat(removed);
    report.stack = report.stack || stack;
  }
  // a virtualised script always has a main function of its own: none at all means that it was not reached
  report.incomplete = report.functions - report.complete;
  if (report.virtualised && (!report.functions || report.unreached)) report.incomplete = Math.max(1, report.incomplete);

  watch.run('idioms', () => improve(ast, { dialect, profile, onError: leaveOut('simplification') }));
  watch.run('names', () => (opts.rename ? renameLocals(ast, { target: profile, onError: leaveOut('choice of names') }) : separateNames(ast)));
  const text = watch.run('print', () => print(ast, { dialect })), hasGaps = report.incomplete > 0;
  const isLost = !text.trim() && report.virtualised && !report.empty && !hasGaps;
  const above = (correction(report) + header({ ...report, incomplete: report.incomplete || 1, problem: '-' })).split('\n').length - 1;
  const problem = watch.run('check', () => {
    if (isLost) return 'nothing of the program is left after the clean-up';
    if (!isLate()) return problemOf(text, dialect, { isWhole: !hasGaps && !opts.keepProtection && !leftOut.size, above });
    leftOut.set('check', 'the text was not checked');
    wasLate = true;
    return null;
  });
  if (!report.unreached && report.failures.some(({ msg }) => LATE.test(msg))) wasLate = true;
  const isCut = parts.some(part => part.isCut);
  const problems = [...leftOut.values(), ...texts.filter(x => x.problem).map(x => `in a text of the script: ${x.problem}`), ...(problem ? [problem] : [])];
  if (isCut) problems.unshift('the statements around the protected script in this file are missing here');
  if (wasLate || problems.length) report.problem = [...(wasLate ? ['the time was up, see --timeout'] : []), ...problems].join('; ');
  if (problems.length) {
    report.incomplete = report.incomplete || 1;
    report.failures.push({ fn: 'main', block: null, msg: report.problem });
  }
  return { text, report, isUseless: Boolean(problem) || isCut };
}

/**
 * @param {string|Buffer} file path of the protected script, or its contents
 * @param {object} options dialect, keepProtection, rename: see the command line; budgetMs: CPU time for the evaluator;
 *   until: moment (Date.now()) by which the result has to be there, as far as it has come by then; budgetMs has no default then;
 *   onProgress({ phase, begins } | { phase, functions }): what is being done, and how many functions have been evaluated
 * @returns {{source: string, report: object}} source: byte string; report: see docs/command-line.md
 */
function deobfuscate(file, options = {}) {
  const opts = { ...DEFAULTS, ...(options.until === undefined ? {} : { budgetMs: Infinity }), ...options };
  const watch = new Stopwatch(phase => opts.onProgress({ phase, begins: true }));
  const { text, report } = until(options.until ?? Infinity, () => recover(watch.run('load', () => reporting(() => readSource(file))), { opts, watch }));
  const source = correction(report) + header(report) + text;
  report.lines = source.replace(/\n$/, '').split('\n').length;
  report.ms = Object.fromEntries(Object.entries(watch.ms).map(([name, ms]) => [name, Math.round(ms)]));
  report.ms.total = Math.round(watch.total());
  report.cpuMs = process.threadCpuUsage ? Math.round((process.threadCpuUsage().user + process.threadCpuUsage().system) / 1000) : report.ms.total;
  return { source, report };
}

module.exports = { deobfuscate };
