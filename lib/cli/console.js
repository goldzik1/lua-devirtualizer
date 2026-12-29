'use strict';
// What the user sees: one line per finished script, and while scripts are running a status line on terminals.
const path = require('path');
const KINDS = require('../inspect/kinds');

const HOSTS = { roblox: 'Roblox', fivem: 'FiveM', luajit: 'LuaJIT', lua51: 'Lua 5.1', lua52: 'Lua 5.2', lua53: 'Lua 5.3', lua54: 'Lua 5.4' };
const LABELS = { ok: 'ok', plain: 'no VM', incomplete: 'incomplete', failed: 'FAILED', different: 'different' };
const PHASES = {
  load: 'unpacking', evaluate: 'evaluating the interpreter', decompile: 'decompiling', cleanup: 'removing the protection', idioms: 'simplifying',
  names: 'choosing names', print: 'printing', inspect: 'looking for what it reaches', check: 'checking the result', verify: 'comparing the behaviour',
};

const SHOWN = 40; // places per script, and in the summary, that --inspect prints; the report has all of them
const OWN = new Set(['text in the script', 'text built at run time']); // origins of code that name nobody else, see ../inspect/origin.js

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const seconds = ms => (ms < 100000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round(ms / 1000) % 60} s`);

/** "3 of 120 functions have gaps ..." - what is wrong with a result, or what it contains */
function contents(r) {
  if (r.empty) return 'the script contains no code';
  if (!r.virtualised) return `plain code without a VM, ${count(r.lines, 'line')}`;
  if (!r.functions || r.unreached) return `only its protection code could be reached, not the program itself${r.unreached ? `: ${r.unreached}` : ''}`;
  const missing = (r.inside || []).filter(({ error }) => error), gaps = r.functions - r.complete - missing.length;
  if (!gaps && !missing.length) return `${count(r.functions, 'function')}, ${count(r.lines, 'line')}`;
  const wrong = gaps ? [`${gaps} of ${count(r.functions, 'function')} ${gaps === 1 ? 'has' : 'have'} gaps, marked with error("devirtualizer: ...")`] : [];
  if (missing.length) wrong.push(`${missing.length === 1 ? 'a protected script' : `${missing.length} protected scripts`} inside of it could not be recovered: ${missing[0].error}`);
  return wrong.join('; ');
}

const isDifferent = entry => Boolean(entry.verify) && entry.verify.kind === 'different';
/** Is there nothing the user has to look at? */
const wentWell = entry => (entry.state === 'ok' || entry.state === 'plain') && !isDifferent(entry) && entry.page !== null; // null: --html without a page

// Messages can contain text of the script: bytes of UTF-8, beside our own text such as the path of a file. It must neither break the line nor control the
// terminal.
const UTF8 = /[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}/g;
const readable = text => (/[^\x00-\xff]/.test(text) ? text : text.replace(UTF8, bytes => Buffer.from(bytes, 'latin1').toString('utf8')));
const harmless = text => text.replace(/[\x00-\x1f\x7f-\x9f\xad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ');
const clean = text => harmless(readable(text));
const nameOf = file => harmless(path.basename(file)); // a name of a file is text already, not bytes

/** entry: element of the report, see docs/command-line.md; name: what the script is called there, see plan.js */
function resultLine(entry, width, name = path.basename(entry.input)) {
  const label = LABELS[entry.state === 'ok' && isDifferent(entry) ? 'different' : entry.state];
  const head = `${label.padEnd(10)}  ${harmless(name).padEnd(width)}  ${seconds(entry.wallMs).padStart(7)}  `;
  if (entry.unprotected) return `${head}not protected with Luraph, read as it is: ${count(entry.lines, 'line')}`;
  if (entry.error) return head + (entry.version ? `Luraph ${entry.version}: ` : '') + clean(entry.error);
  const made = `Luraph${entry.version ? ` ${entry.version}` : ''}${entry.virtualised ? ` for ${HOSTS[entry.profile] || entry.profile}` : ''}`;
  const behaviour = entry.verify && `behaviour: ${entry.verify.verdict}`;
  return head + clean([`${made}: ${contents(entry)}`, entry.problem, behaviour].filter(Boolean).join('; '));
}

const NAMED = new Set(['address', 'chat', 'data']); // the name says it all
const ARROW = '<-'; // only this tool says where code comes from, not a comment or a text in the line of the script
const placeOf = ({ what, name, text }) => clean(NAMED.has(what) ? name : text).replaceAll(ARROW, '< -');

/** "load(body)()  <- https://a.example/x"; an address or file that the code in the line shows anyway is not said again */
function placeLine(finding) {
  const { what, line, from } = finding, place = placeOf(finding), told = from ? clean(from) : '';
  const isShown = !told || (!place.includes('--') && place.includes(told.replace(/^(?:file|asset) /, '')));
  return `  ${KINDS[what].padEnd(18)} line ${String(line).padEnd(6)} ${place}${isShown ? '' : `  ${ARROW} ${told}`}`;
}

/** What --inspect found, one line per place. isOneOfMany: the summary says for all scripts what an empty list means. */
function findingLines({ findings, state, unreached, conversation = [] }, isOneOfMany = false) {
  if (!findings) return [];
  const lines = findings.slice(0, SHOWN).map(placeLine);
  if (findings.length > SHOWN) lines.push(`  and ${count(findings.length - SHOWN, 'more place')}, see --report`);
  if (unreached) lines.push(...conversation.map(text => `  before it stopped  ${clean(text).slice(0, 160)}`), '  the program itself was not reached, so it was not searched');
  else if (!findings.length) {
    const doubts = [state === 'incomplete' && 'gaps were not searched', !isOneOfMany && 'names can be built at run time'].filter(Boolean).join(' and ');
    lines.push(`  found nothing that reaches outside${doubts && `; ${doubts}, so this is no proof`}`);
  }
  return lines;
}

/** Which scripts run code that is not their own, or that can be somebody else's? In a directory with hundreds of them nobody reads every line. */
function foreignCode(entries) {
  const places = entries.flatMap(({ input, findings }) => (findings || []).filter(f => f.what === 'code' && !OWN.has(f.from)).map(f => ({ ...f, input })));
  return [
    ...placesOf(places.filter(({ from }) => from), 'code from elsewhere', ({ from }) => clean(from)),
    ...placesOf(places.filter(({ from }) => !from), 'code, and the tool cannot tell from where', placeOf),
  ];
}

function placesOf(places, what, say) {
  if (!places.length) return [];
  const scripts = new Set(places.map(({ input }) => input)).size;
  const rows = places.slice(0, SHOWN).map(place => [harmless(`${place.input}:${place.line}`), say(place)]);
  const width = Math.min(60, Math.max(...rows.map(([where]) => where.length)));
  const more = places.length > SHOWN ? [`  and ${count(places.length - SHOWN, 'more place')}, see --report`] : [];
  return [`${count(scripts, 'script')} ${scripts === 1 ? 'loads' : 'load'} ${what}:`, ...rows.map(([where, text]) => `  ${where.padEnd(width)}  ${text}`), ...more];
}

/** isInspection: --inspect was given, nothing was written */
function summary(entries, ms, isInspection = false) {
  const of = state => entries.filter(e => e.state === state).length;
  const parts = [`${of('ok') + of('plain')} of ${count(entries.length, 'script')} ${isInspection ? 'inspected' : 'recovered'} completely`];
  if (of('incomplete')) parts.push(`${of('incomplete')} with gaps`);
  if (of('failed')) parts.push(`${of('failed')} failed`);
  const different = entries.filter(isDifferent).length;
  if (different) parts.push(`${different} ${different === 1 ? 'does' : 'do'} not behave like the original`);
  const line = `${parts.join(', ')} (${seconds(ms)})`;
  if (!isInspection) return line;
  return [line, ...foreignCode(entries), 'Names can be built at run time, so a script can reach more than its list says.'].join('\n');
}

class Console {
  constructor({ total, width, quiet, inspect = false, out = process.stdout, err = process.stderr }) {
    Object.assign(this, { total, width, quiet, inspect, out, err, finished: 0, running: new Map(), shown: false });
    this.live = !quiet && Boolean(err.isTTY);
    if (!this.live) return;
    this.timer = setInterval(() => this.draw(), 250);
    this.timer.unref();
  }

  start(input) { this.running.set(input, { since: Date.now() }); }
  progress(input, p) { Object.assign(this.running.get(input) || {}, p); }

  finish(input, entry, name) {
    this.running.delete(input);
    this.finished++;
    this.clear();
    if (!this.quiet || !wentWell(entry)) this.out.write([resultLine(entry, this.width, name), ...(this.inspect ? findingLines(entry, this.total > 1) : [])].join('\n') + '\n');
  }

  end(text) {
    clearInterval(this.timer);
    this.clear();
    if (text && !this.quiet) this.out.write(text + '\n');
  }

  // "3/12  big.lua: evaluating the interpreter, 123 functions, 12 s | other.lua: unpacking, 1 s"
  status() {
    const jobs = [...this.running].map(([input, { since, phase, functions }]) => {
      const steps = [PHASES[phase] || 'starting'];
      if (functions) steps.push(count(functions, 'function'));
      return `${nameOf(input)}: ${steps.concat(`${Math.round((Date.now() - since) / 1000)} s`).join(', ')}`;
    });
    return `${this.total > 1 ? `${this.finished}/${this.total}  ` : ''}${jobs.join(' | ')}`;
  }

  draw() {
    const room = (this.err.columns || 80) - 1, text = this.status();
    this.err.write(`\r${text.length > room ? text.slice(0, room - 3) + '...' : text}\x1b[K`);
    this.shown = true;
  }

  clear() {
    if (this.shown) this.err.write('\r\x1b[K');
    this.shown = false;
  }
}

module.exports = { HOSTS, contents, Console, resultLine, findingLines, summary, wentWell, readable };
