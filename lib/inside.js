'use strict';
/*
 * The programs inside of the programs of a file, any number of levels deep: in the code (vm/nested.js), where they are loaded and evaluated like
 * the parts of a file, and in its texts (vm/texts.js), each of which goes through the pipeline like a file of its own. They share the time with
 * the program around them. One that cannot be recovered is a gap in the report, and its loader stays in the result as it is.
 */
const { load } = require('./vm/load');
const { versionOf } = require('./vm/source');
const { isMarked, holdsMarked, isProtectedSource } = require('./vm/loaders');
const { takeOut, mayHoldLoader, besideLoader } = require('./vm/nested');
const { textsIn } = require('./vm/texts');
const { sComment } = require('./dec/ast');
const { walk, unshare } = require('./dec/scope');
const { gaps } = require('./dec/cleanup');
const { internalError } = require('./bugs');
const { parse } = require('./lang/parser');

const TRIES = 6; // sources that are tried for one encoded text until one starts its program
const RUN_MS = 25000; // one run on one host, as in load.js
const LEAST_MS = 1000; // with less time left nothing is tried any more
const NO_TIME = 'there was no time left for it';

const limitsIn = left => ({ ms: Math.min(RUN_MS, left / 3), totalMs: left / 2 }); // for load.js

class Inside {
  /**
   * timeLeft(): ms
   * evaluate(loaded) -> part of a file with its program, or a text that says why it is of no use
   * write(part): makes part.ast for a program that was found
   * recover(input, limits) -> { text, report, isUseless }: a script from start to finish, see pipeline.js
   * onError(error): a search has failed because of a bug, and what it would have found stays as it is
   */
  constructor({ watch, timeLeft, evaluate, write, recover, onError }) {
    Object.assign(this, { watch, timeLeft, evaluate, write, recover, onError });
    this.programs = new Map(); // encoded texts -> part; the same program can be inside more than once
    this.scripts = new Map(); // text that is a protected script -> { source, report }, or { reason }: why it stays one
    this.kept = new Map(); // text that still is one -> why
    this.searched = new Set();
    this.refused = new Map(); // encoded texts -> { texts, tries, reason }: the first reason, it belongs to the most likely place
    this.refusedInFile = null;
  }

  /** `instead`: the result when the search fails */
  guarded(instead, search) {
    try {
      return this.watch.run('load', search);
    } catch (error) {
      this.onError(error);
      return instead;
    }
  }

  // ---- in the code ----

  /** What a file has in it beside a loader, see vm/nested.js. */
  beside(ast) { return this.guarded({ own: [], added: [] }, () => besideLoader(ast)); }

  /** Does a file start a protected script that is one of its texts? */
  hasScript(ast) { return this.guarded(false, () => [...textsIn(ast).keys()].some(isProtectedSource)); }

  /**
   * Takes the programs out of the code of a file that is not protected itself. That code stays what it is, so this is done once and before anybody
   * knows the host.
   * @returns {string|null} the host that could start the first one; null if none can be recovered, then the search leaves no trace
   */
  searchFile(part, dialect) {
    const { refused, kept } = this;
    Object.assign(this, { refused: new Map(refused), kept: new Map(kept) });
    this.takeOut(part, dialect);
    const scripts = this.read(part), hosts = [...part.inside.map(({ program }) => program.profile), ...scripts.map(({ report }) => report.profile)];
    if (hosts.length) return hosts[0];
    Object.assign(this, { refused, kept });
    return null;
  }

  /** The search in programs starts, also once more when their code will be written for another host. What has been evaluated is still right. */
  begin() {
    this.refusedInFile = this.refusedInFile || this.refused;
    this.refused = new Map(this.refusedInFile);
    this.searched = new Set();
  }

  /** Looks for programs in the code of a program, and in theirs. */
  search(part, dialect) {
    if (this.searched.has(part)) return;
    this.searched.add(part);
    if (part.program) this.takeOut(part, dialect);
    for (const { program } of part.inside) {
      if (this.searched.has(program)) continue;
      this.write(program);
      this.search(program, dialect);
    }
  }

  /** Afterwards part.inside is [{ name, program: part }], part.gone the functions whose gaps went with a loader. */
  takeOut(part, dialect) {
    const main = part.ast.main || part.ast, before = gaps(main);
    part.inside = this.guarded([], () => takeOut(main, {
      dialect,
      start: (source, texts) => this.start(source, texts),
      accept: (loaded, texts) => this.accept(loaded, texts),
    }));
    if (!part.inside.length) return;
    const after = gaps(main);
    part.gone = [...before].filter(fn => !after.has(fn));
  }

  start(source, texts) {
    const key = texts.join('\0'), known = this.refused.get(key) || { texts, tries: 0, reason: null }, left = this.timeLeft();
    const refuse = reason => { known.reason = known.reason || reason; return null; };
    this.refused.set(key, known);
    if (known.tries++ >= TRIES) return null;
    if (left < LEAST_MS) return refuse(NO_TIME);
    try {
      const loaded = load(null, { input: { source, ast: parse(source), version: null }, limits: limitsIn(left) });
      if (loaded.printed) return refuse('something is printed before it starts, so there is more than its loader');
      return loaded.main && !loaded.unreached ? loaded : refuse(loaded.unreached || 'there is no interpreter in it');
    } catch (error) {
      return refuse(error.expected ? error.message : internalError(error));
    }
  }

  accept(loaded, texts) {
    const key = texts.join('\0'), known = this.refused.get(key);
    let part = this.programs.get(key);
    if (!part) {
      try {
        part = this.evaluate(loaded);
      } catch (error) {
        part = internalError(error);
      }
      if (typeof part === 'string') {
        known.reason = known.reason || part;
        return null;
      }
      this.programs.set(key, part);
    }
    known.tries = 0;
    return part;
  }

  // ---- in texts ----

  /** The protected scripts in the texts of part.ast become their source. Returns these. */
  read(part) {
    const main = part.ast.main || part.ast, noted = new Set(), found = [], search = () => this.guarded(new Map(), () => textsIn(main));
    if (!search().size) return found;
    unshare(main);
    for (const [text, { nodes, statements, isAlone }] of search()) {
      if (!mayHoldLoader(parse(text).main)) continue;
      const script = isAlone ? this.scriptIn(text) : this.keep(text, 'the script does something else with its text as well');
      if (!script) continue;
      found.push(script);
      for (const node of nodes) Object.assign(node, { v: script.source, isScript: true });
      for (const { list, s } of statements) {
        if (!noted.has(s)) list.splice(list.indexOf(s), 0, sComment('this text was a protected script of its own:'));
        noted.add(s);
      }
    }
    return found;
  }

  keep(text, reason) {
    if (holdsMarked(text)) this.kept.set(text, reason); // without a mark it may not be a script of Luraph at all
    return null;
  }

  scriptIn(text) {
    if (!this.scripts.has(text)) this.scripts.set(text, this.recoverText(text));
    const script = this.scripts.get(text);
    return script.reason ? this.keep(text, script.reason) : script;
  }

  recoverText(text) {
    const left = this.timeLeft();
    if (left < LEAST_MS) return { reason: NO_TIME };
    try {
      const { text: result, report, isUseless } = this.recover({ source: text, ast: parse(text), version: versionOf(text) }, limitsIn(left));
      const { complete, unreached, failures, problem } = report, source = result.trim();
      if (!complete || unreached) return { reason: unreached || (failures[0] || { msg: 'there is no program in it' }).msg };
      if (isUseless) return { reason: problem };
      return { source: source.includes('\n') ? `${source}\n` : source, report };
    } catch (error) {
      return { reason: error.expected ? error.message : internalError(error) };
    }
  }

  /** The reports about the scripts that were in texts. */
  reports() { return [...this.scripts.values()].flatMap(({ report }) => (report ? [report] : [])); }

  /** Why the programs whose encoded texts are still in the finished code are missing: one reason for each. */
  missing(ast) {
    const left = new Set();
    walk((ast.main || ast).body, { expr: e => { if (e.t === 'str' && isMarked(e.v)) left.add(e.v); } });
    const reasons = [];
    for (const { texts, reason } of this.refused.values()) {
      if (reason === null || !texts.some(text => left.has(text))) continue;
      reasons.push(reason);
      texts.forEach(text => left.delete(text));
    }
    for (const _ of left) reasons.push('its loader needs values that only the running script has');
    return [...reasons, ...this.kept.values()];
  }
}

module.exports = { Inside };
