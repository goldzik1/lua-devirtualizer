'use strict';
/*
 * Scripts inside of a script: the complete texts that its loaders can get, `queue_on_teleport([[ ... ]])`.
 *
 * What load() gets has the global variables of the script around it, so both are looked at together: the text becomes a function that is called at
 * the end of the script. A text for the next server, or one that gets an environment of its own, is a script for itself.
 */
const { unparen } = require('../dec/naming/nodes');
const { parse } = require('../lang/parser');
const { LEAF } = require('./values');
const { ENVIRONMENTS } = require('./paths');

const NEXT_SERVER = new Set(['queue_on_teleport', 'queueonteleport', 'syn.queue_on_teleport', 'fluxus.queue_on_teleport']);
const LOADERS = new Set(['load', 'loadstring', 'RunString', 'RunStringEx', 'CompileString', ...NEXT_SERVER]); // their first argument is a script
const STEPS = 300000; // for the questions of all loaders
const UNKNOWN = [null];

/** Questions with steps of their own, so that they take none from those about the origins of code, see values.js. */
class Questions {
  constructor(steps) { this.left = steps; }

  /** null: there were not enough steps */
  ask(values, question) {
    const { total } = values;
    values.total = this.left;
    const answer = values.ask(question);
    this.left = values.total;
    values.total = total;
    return answer;
  }
}

class InnerScripts {
  /** room: characters that all texts can have together. Literals are a part of the script, only `..` can make more of them */
  constructor(dialect, room) {
    this.dialect = dialect;
    this.room = this.longest = room;
    this.isIncomplete = false; // was a text left out? Then nobody knows which global variables the script inside sets
    this.questions = new Questions(STEPS);
    this.scripts = new Map(); // text -> { text, main }, null when it is no script
    this.shared = new Set(); // those that have the global variables of the script around them
    this.at = new Map(); // node that names a loader -> [{ script, isShared, hasEnvironment }]
  }

  /** Looks for the texts of all loaders. The answer: new scripts that share the global variables; isLast: they are too deep, leave them out. */
  collect({ paths, origins, calls }, isLast) {
    const added = [];
    this.at.clear();
    for (const [e, lists] of calls.lists) {
      const name = paths.can(e).find(x => LOADERS.has(x));
      if (!name) continue;
      const list = lists.flatMap(args => {
        // load(code, name, mode, environment) or load(code, ...)
        const hasEnvironment = args.length > 3 ? !ENVIRONMENTS.has(paths.of(args[3])) : args.length > 1 && args[args.length - 1].t === 'vararg';
        return this.of(origins, args[0]).map(script => ({ script, hasEnvironment, isShared: !hasEnvironment && !NEXT_SERVER.has(name) }));
      });
      for (const { script, isShared } of list) {
        if (!isShared || this.shared.has(script)) continue;
        if (isLast) { this.isIncomplete = true; continue; }
        this.shared.add(script);
        added.push(script);
      }
      this.at.set(e, list.filter(({ script, isShared }) => !isShared || this.shared.has(script)));
    }
    return added;
  }

  /** The scripts that an expression can stand for. */
  of(origins, e) {
    const texts = this.questions.ask(origins.values, () => this.texts(origins, e, null));
    if (!texts) this.isIncomplete = true;
    return [...new Set(texts || [])].map(text => text !== null && this.read(text)).filter(Boolean);
  }

  /** All texts that a value can have; null among them: something else as well. */
  texts(origins, e, env, i = 0) {
    e = unparen(e);
    if (!e || e.t === 'nil') return [];
    const { values } = origins;
    return values.inside(e, env, () => UNKNOWN, () => {
      const next = values.follow(e, env, i);
      if (next === null) return UNKNOWN;
      if (next !== LEAF) return next.flatMap(x => (x.handler || x.part ? UNKNOWN : this.texts(origins, x.e, x.env, x.i)));
      if (e.t === 'str' || e.t === 'num') return [String(e.v)];
      if (e.t !== 'bin' || e.op !== '..') return UNKNOWN;
      let text = '';
      for (const x of origins.operands(e)) {
        // one that can be something else as well would make a script with a harmless address of one that loads from anywhere
        const [part, ...others] = new Set(this.texts(origins, x, env));
        if (typeof part !== 'string' || others.length) return UNKNOWN;
        text += part;
        if (text.length <= this.longest) continue;
        this.isIncomplete = true;
        return UNKNOWN;
      }
      return [text];
    });
  }

  read(text) {
    if (!this.scripts.has(text)) {
      this.scripts.set(text, null);
      this.room -= text.length;
      try {
        if (this.room >= 0) this.scripts.set(text, { text, main: parse(text, { dialect: this.dialect }).main }); else this.isIncomplete = true;
      } catch (error) {
        if (error instanceof RangeError) this.isIncomplete = true; // else a text that is no script
      }
    }
    return this.scripts.get(text);
  }
}

module.exports = { InnerScripts, Questions, LOADERS };
