'use strict';
/*
 * What a script reaches outside of itself, for somebody who has to decide whether to run it: requests, files, commands, code it loads. This is
 * the work of --inspect, which writes no source.
 *
 *   inspectScript(file, options) -> { report }   like deobfuscate() of pipeline.js, with report.findings; a script without protection is read as it is
 *   findingsOf(text, dialect)    -> [{ what, name, line, text }], in the order of ORDER
 *     what  one of ORDER    name  the function, address or size    line, text  where it stands in the readable script
 *
 * Every place that names such a function counts, not only calls: `local send = PerformHttpRequest` is worth a look as well. A script can build
 * names and addresses while it runs, so an empty list is no proof.
 */
const { parse, lex, lineStarts } = require('./lang/parser');
const { eachExpr, eachBody, eachSub } = require('./dec/scope');
const { unparen } = require('./dec/naming/nodes');
const { deobfuscate } = require('./pipeline');
const { readSource } = require('./vm/source');

const ORDER = ['code', 'command', 'web', 'file', 'person', 'settings', 'hidden', 'data', 'address']; // the most dangerous ones first

const words = text => text.trim().split(/\s+/);
const table = lists => new Map(Object.entries(lists).flatMap(([what, names]) => words(names).map(name => [name, what])));

const FUNCTIONS = table({
  code: 'load loadstring loadfile dofile RunString RunStringEx CompileString',
  command: 'os.execute io.popen ExecuteCommand RunConsoleCommand client.exec',
  web: `PerformHttpRequest PerformHttpRequestAwait PerformHttpRequestInternal PerformHttpRequestInternalEx request http_request syn.request
    http.request https.request http.get http.post http.Fetch http.Post HTTP WebSocket.connect`,
  file: `io.open io.lines io.input io.output os.remove os.rename LoadResourceFile SaveResourceFile readfile writefile appendfile delfile
    listfiles makefolder delfolder file.Open file.Read file.Write file.Append file.Delete`,
  person: 'GetPlayerIdentifiers GetPlayerIdentifier GetPlayerIdentifierByType GetPlayerEndpoint GetPlayerToken gethwid',
  settings: 'GetConvar GetConvarInt os.getenv',
});
const METHODS = table({ code: 'GetObjects LoadAsset', web: 'HttpGet HttpGetAsync HttpPost HttpPostAsync PostAsync RequestAsync' });
const ENVIRONMENTS = new Set(['_G', '_ENV', 'getfenv()', 'getgenv()', 'getrenv()']);

const ADDRESS = /\b(?:https?|wss?):\/\/[^\s"'<>\\]+|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])/gi;
const isData = s => s.length >= 200 && !/\s/.test(s);
const EXCERPT = 160;

/** Finds the token of a text at or behind a position: the nodes of texts do not say where they are. */
class Tokens {
  constructor(text, dialect) {
    this.places = new Map(); // value -> positions in ascending order
    this.taken = new Map(); // positions that a finding already has: list -> [index -> index to go on with]
    for (const { k, v, p } of lex(text, { dialect })) {
      if (k !== 'str') continue;
      const list = this.places.get(v);
      if (list) list.push(p); else this.places.set(v, [p]);
    }
  }

  find(value, from) {
    const list = this.places.get(value);
    if (!list) return from;
    if (!this.taken.has(list)) this.taken.set(list, []);
    const taken = this.taken.get(list);
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle] < from) low = middle + 1; else high = middle;
    }
    // the same text twice in one statement: two places
    let free = low;
    while (taken[free] !== undefined) free = taken[free];
    for (let next; low < free; low = next) { next = taken[low]; taken[low] = free + 1; }
    taken[free] = free + 1;
    return free < list.length ? list[free] : from;
  }
}

/** `local http = require("socket.http")` -> http stands for that value, as long as nothing else is assigned to it. */
function aliasesOf(main) {
  const values = new Map(), changed = new Set();
  const block = list => {
    for (const s of list) {
      if (s.t === 'local') s.vs.forEach((b, i) => { if (s.r[i]) values.set(b, s.r[i]); });
      if (s.t === 'assign') for (const l of s.l) if (l.t === 'local_') changed.add(l.b);
      eachExpr(s, expr);
      eachBody(s, block);
    }
  };
  const expr = e => { if (e.t === 'func') block(e.body); else eachSub(e, expr); };
  block(main.body);
  for (const b of changed) values.delete(b);
  return values;
}

const textOf = e => (e && e.t === 'str' ? e.v : null);

function findingsOf(text, dialect = 'any') {
  const ast = parse(text, { dialect }), tokens = new Tokens(text, dialect), aliases = aliasesOf(ast.main), starts = lineStarts(text);
  const found = new Map();

  const add = (what, name, at) => {
    let low = 0, high = starts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= at) low = middle; else high = middle;
    }
    const line = low + 1, key = what === 'address' ? `${what} ${name}` : `${what} ${line} ${name}`;
    if (found.has(key)) return;
    // of a long line, a minified script for example, the part around the place
    const whole = text.slice(starts[low], starts[low + 1]).trimEnd(), begin = whole.length > EXCERPT ? Math.max(0, at - starts[low] - 40) : 0;
    const part = whole.slice(begin, begin + EXCERPT).trim();
    found.set(key, { what, name, line, text: `${begin ? '...' : ''}${part}${begin + EXCERPT < whole.length ? '...' : ''}` });
  };

  /** "http.request", also for _G.http["request"] and for variables that hold a part of it; null for everything else */
  const pathOf = (e, depth = 0) => {
    e = unparen(e);
    if (!e || depth > 20) return null;
    if (e.t === 'global') return e.v;
    if (e.t === 'local_') return aliases.has(e.b) ? pathOf(aliases.get(e.b), depth + 1) : null;
    if (e.t === 'index') {
      const base = pathOf(e.o, depth + 1), key = textOf(e.k);
      if (base === null || key === null) return null;
      return ENVIRONMENTS.has(base) ? key : `${base}.${key}`;
    }
    if (e.t === 'method' && /^(?:GetService|service|getService)$/.test(e.name)) return textOf(e.a[0]);
    if (e.t !== 'call') return null;
    const f = pathOf(e.f, depth + 1);
    if (f === 'require' && textOf(e.a[0]) !== null) return textOf(e.a[0]).replace(/^.*[./]/s, '');
    return f === null ? null : `${f}()`;
  };

  const texts = (value, at) => {
    for (const [address] of value.matchAll(ADDRESS)) {
      if (/^\d/.test(address) && address.split(/[.:]/).slice(0, 4).some(n => Number(n) > 255)) continue;
      add('address', address.replace(/(?<![.,;:!?)\]}])[.,;:!?)\]}]+$/, ''), at);
    }
    if (isData(value)) add('data', `${value.length} characters`, at);
  };

  /** Also for `game.HttpGet`, which is the same function as in game:HttpGet(url). */
  const methodOf = (object, name) => METHODS.get(name) || (name === 'GetAsync' && /(?:^|\.)HttpService$/.test(pathOf(object) || '') ? 'web' : null);

  // at: the expression begins there or behind it
  const look = (e, at) => {
    const place = e.p === undefined ? at : e.p; // the parser gives no place to the name in `function os.execute()`
    const path = e.t === 'global' || e.t === 'index' ? pathOf(e) : null;
    if (path !== null && FUNCTIONS.has(path)) add(FUNCTIONS.get(path), path, place);
    switch (e.t) {
      case 'str': texts(e.v, tokens.find(e.v, at)); return;
      case 'interp':
        for (const part of e.parts) if (typeof part === 'string') texts(part, at); else look(part, at);
        return;
      case 'func': visit(e.body); return;
      case 'index': {
        const base = pathOf(e.o);
        if ((ENVIRONMENTS.has(base) || base === 'os' || base === 'io') && !['str', 'num'].includes(unparen(e.k).t)) add('hidden', `${base}[...]`, place);
        const what = methodOf(e.o, textOf(e.k));
        if (what) add(what, textOf(e.k), place);
        look(e.o, at);
        look(e.k, place);
        return;
      }
      case 'call':
        // Roblox: the number of a module that somebody has uploaded
        if (pathOf(e.f) === 'require' && e.a[0] && unparen(e.a[0]).t === 'num') add('code', `require(${unparen(e.a[0]).v})`, e.p);
        look(e.f, at);
        for (const x of e.a) look(x, e.p);
        return;
      case 'method': {
        const what = methodOf(e.o, e.name);
        if (what) add(what, e.name, e.p);
        look(e.o, at);
        for (const x of e.a) look(x, e.p);
        return;
      }
      case 'bin': look(e.l, at); look(e.r, e.p); return;
      default: eachSub(e, x => look(x, at));
    }
  };
  const visit = list => {
    for (const s of list) {
      eachExpr(s, e => look(e, s.p));
      eachBody(s, visit);
    }
  };
  visit(ast.main.body);
  return [...found.values()].sort((a, b) => ORDER.indexOf(a.what) - ORDER.indexOf(b.what) || a.line - b.line);
}

/** @param file, options see deobfuscate() */
function inspectScript(file, options = {}) {
  let source, report;
  try {
    ({ source, report } = deobfuscate(file, options));
  } catch (error) {
    if (!error.unprotected) throw error;
    ({ source } = readSource(file));
    report = { ...error.report, profile: null, dialect: null, virtualised: false, unprotected: true, functions: 0, complete: 0, incomplete: 0, failures: [], lines: source.trimEnd().split('\n').length };
  }
  report.findings = findingsOf(source, report.dialect || 'any');
  return { report };
}

module.exports = { inspectScript, findingsOf };
