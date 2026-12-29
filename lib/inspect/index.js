'use strict';
/*
 * What a script reaches outside of itself, for somebody who has to decide whether to run it: requests, files, commands, code it loads. This is
 * the work of --inspect, which writes no source.
 *
 *   inspectScript(file, options) -> { report }   like deobfuscate() of pipeline.js, with report.findings; a script without protection is read
 *     as it is
 *   findingsOf(text, dialect)    -> [{ what, name, line, text, from? }], in the order of kinds.js
 *     what  one of kinds.js    name  the function, address or size    line, text  where it stands in the readable script
 *     from  only for code, and only when it is known: where the code comes from, see origin.js
 *   All texts consist of bytes, like the script.
 *
 * A constant text that a loader gets is searched as well, and what it reaches is told at the first loader that gets it, see inner.js.
 *
 * Every place that names such a function counts, not only calls: `local send = PerformHttpRequest` is worth a look as well. A script can build
 * names and addresses while it runs, so an empty list is no proof.
 */
const { parse, lex, lineStarts } = require('../lang/parser');
const { eachExpr, eachBody, eachSub } = require('../dec/scope');
const { unparen } = require('../dec/naming/nodes');
const { Paths, ENVIRONMENTS, HEIR, textOf } = require('./paths');
const { Origins, OWN } = require('./origin');
const { Calls } = require('./calls');
const { InnerScripts, Questions, LOADERS } = require('./inner');
const { REQUESTS, REQUEST_METHODS } = require('./requests');
const { deobfuscate } = require('../pipeline');
const { readSource } = require('../vm/source');
const KINDS = require('./kinds');

const ORDER = Object.keys(KINDS);

const words = text => text.trim().split(/\s+/);
const table = lists => new Map(Object.entries(lists).flatMap(([what, names]) => words(names).map(name => [name, what])));

const FUNCTIONS = table({
  code: `${[...LOADERS].join(' ')} loadfile dofile package.loadlib ffi.load ffi.C`,
  command: 'os.execute io.popen ExecuteCommand RunConsoleCommand client.exec',
  change: `hookfunction hookfunc hookmetamethod replaceclosure setreadonly make_writeable setupvalue setconstant debug.setupvalue debug.setconstant`,
  web: `${[...REQUESTS].join(' ')} PerformHttpRequest PerformHttpRequestInternal PerformHttpRequestInternalEx SetHttpHandler
    http.get http.post http.Fetch http.Post HTTP`,
  file: `io.open io.lines io.input io.output os.remove os.rename LoadResourceFile SaveResourceFile readfile writefile appendfile delfile
    listfiles makefolder delfolder file.Open file.Read file.Write file.Append file.Delete`,
  person: 'GetPlayerIdentifiers GetPlayerIdentifier GetPlayerIdentifierByType GetPlayerEndpoint GetPlayerToken gethwid get_hwid',
  settings: 'GetConvar GetConvarInt os.getenv',
});
const METHODS = table({
  code: 'GetObjects LoadAsset',
  web: `${[...REQUEST_METHODS].filter(name => name !== 'GetAsync').join(' ')} RequestInternal`, // a data store has a GetAsync as well
  person: 'GetClientId GetCountryRegionForPlayerAsync',
});

const ADDRESS = /\b(?:https?|wss?):\/\/[^\s"'<>\\]+|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])/gi;
// Kinds of addresses that are worth more than the others. The pattern "https://discord.com/api/webhooks/..."
// in a text for users leads to no chat.
const CHAT = /^https?:\/\/(?:[^/]+\/api(?:\/v\d+)?\/webhooks\/\d|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/(?:%|$)|api\.telegram\.org\/)/i;
const IP_SERVICES = new Set(words(`api.ipify.org api64.ipify.org ip-api.com pro.ip-api.com ipinfo.io icanhazip.com ipv4.icanhazip.com
  checkip.amazonaws.com ifconfig.me ipapi.co api.myip.com api.my-ip.io ipwho.is ident.me`)); // they tell the public IP address of whoever asks
const hostOf = address => address.replace(/^\w+:\/\//, '').replace(/[:/?#].*$/s, '').toLowerCase();
const addressKind = address => (CHAT.test(address) ? 'chat' : IP_SERVICES.has(hostOf(address)) ? 'person' : 'address');
const ONCE = new Set(['address', 'chat', 'change']); // the first place of each name is enough

const addressesIn = text => Array.from(text.matchAll(ADDRESS), ([address]) => address)
  .filter(address => !/^\d/.test(address) || address.split(/[.:]/).slice(0, 4).every(n => Number(n) <= 255));

const GAP = '\u2026', GAP_BYTES = '\xe2\x80\xa6'; // what origin.js writes for the unknown parts of a text
/** Of an address with gaps the known beginning; that of a chat is worth telling without its host as well. */
function knownPart(address) {
  const [start, afterHost, ...others] = address.split(GAP);
  if (afterHost === undefined || !/^\w+:\/\/$/.test(start)) return start;
  return CHAT.test(start + GAP + afterHost) ? start + GAP_BYTES + afterHost + (others.length ? GAP_BYTES : '') : '';
}

const isData = s => s.length >= 200 && !/\s/.test(s);
const EXCERPT = 160;
const LEVELS = 2; // of scripts inside of scripts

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

function findingsOf(text, dialect = 'any') {
  try {
    return search(text, dialect, LEVELS);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return search(text, dialect, 0, true); // a script inside that is nested too deep must not hide what the script around it does
  }
}

function factsOf(main) {
  const paths = new Paths(main);
  return { paths, origins: new Origins(main, paths), calls: new Calls(main, paths) };
}

function search(text, dialect, levels, isIncomplete = false) {
  const { main } = parse(text, { dialect }), own = [...main.body], tokens = new Tokens(text, dialect), starts = lineStarts(text);
  const inner = new InnerScripts(dialect, text.length * levels), loaders = [], found = new Map();
  let facts = factsOf(main), metatables = false;
  let outer = null, isSure = true; // the place of the loader whose text is looked at; does the text have the functions of the host?
  for (let level = 0, added = [main]; levels && added.length; level++) {
    added = inner.collect(facts, level === levels);
    for (const { main: f } of added) main.body.push({ t: 'call', e: { t: 'call', f, a: [], p: 0 }, p: 0 });
    if (added.length) facts = factsOf(main);
  }
  const { paths, origins, calls } = facts;
  inner.isIncomplete ||= isIncomplete;

  const add = (what, name, at, from) => {
    if (outer !== null) at = outer;
    if (!isSure || (inner.isIncomplete && OWN.has(from))) from = undefined;
    let low = 0, high = starts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= at) low = middle; else high = middle;
    }
    const line = low + 1, key = ONCE.has(what) ? `${what} ${name}` : `${what} ${line} ${name} ${from || ''}`;
    if (found.has(key)) return;
    // of a long line, a minified script for example, the part around the place
    const whole = text.slice(starts[low], starts[low + 1]).trimEnd(), begin = whole.length > EXCERPT ? Math.max(0, at - starts[low] - 40) : 0;
    const part = whole.slice(begin, begin + EXCERPT).trim();
    found.set(key, { what, name, line, text: `${begin ? '...' : ''}${part}${begin + EXCERPT < whole.length ? '...' : ''}`, ...(from && { from }) });
  };

  // without the punctuation behind it: "see https://a.example/x, please"
  const addAddress = (address, at) => add(addressKind(address), address.replace(/(?<![.,;:!?)\]}])[.,;:!?)\]}]+$/, ''), at);
  const texts = (value, at, addresses = addressesIn(value)) => {
    for (const address of addresses) addAddress(address, at);
    if (isData(value)) add('data', `${value.length} characters`, at);
  };

  const questions = new Questions(100000);
  /** e: a text that is made of the parts, [[part, it begins there or behind it]]. "https://" .. host .. "/run" has an address that no part has */
  const composed = (e, parts) => {
    const isClue = x => x.t === 'str' && /:\/\/|\/webhooks\//.test(x.v);
    const wholes = parts.some(([x]) => isClue(unparen(x))) ? questions.ask(origins.values, () => origins.texts(e, null)) || [] : [];
    let addresses = wholes.flatMap(addressesIn).map(knownPart).filter(address => /^\w+:\/\/./.test(address)), place = null;
    for (const [part, at] of parts) {
      const x = unparen(part);
      if (x.t !== 'str') { look(part, at); continue; }
      const p = x.p === undefined ? tokens.find(x.v, at) : x.p, own = addressesIn(x.v);
      if (place === null && isClue(x)) place = p;
      addresses = addresses.filter(address => !own.some(it => it.startsWith(address)));
      const isFormat = e.t === 'call' || e.t === 'method', known = own.map(it => (isFormat ? it.replace(/%.*/s, '') : it));
      texts(x.v, p, own.filter((it, k) => !addresses.some(address => address.startsWith(known[k]))));
    }
    for (const address of addresses) addAddress(address, place);
  };

  /** f: the function that is named here, skip: arguments in front of the one that matters */
  const originOf = (what, name, f, skip = 0) => {
    const code = what === 'code' ? calls.argument(f, skip) : null;
    return code ? origins.of(name, code) : undefined;
  };

  /** Also for `game.HttpGet`, which is the same function as in game:HttpGet(url). */
  const isHttpService = e => paths.holders(e).some(name => /(?:^|\.)HttpService$/.test(name));
  const methodOf = (object, name) => METHODS.get(name) || (name === 'GetAsync' && isHttpService(object) ? 'web' : null);

  /** What an expression says about the host: x.load, rawget(x, "load"), and x[key] when nobody knows which of its functions that is. */
  const named = (e, place) => {
    const [object, key] = paths.partsOf(e) || [], names = (object || e.t === 'global') && !paths.isTableOfModules(object) ? paths.can(e) : [];
    if (names.includes('getrawmetatable')) metatables = true;
    const name = names.find(x => FUNCTIONS.has(x));
    if (name) add(FUNCTIONS.get(name), name, place, originOf(FUNCTIONS.get(name), name, e));
    if (inner.at.has(e)) loaders.push({ scripts: inner.at.get(e), place: outer === null ? place : outer });
    if (!object || ['str', 'num'].includes(unparen(key).t)) return;
    const host = paths.holders(object).find(x => ENVIRONMENTS.has(x) || x === HEIR || x === 'os' || x === 'io');
    if (host) add('hidden', `${host === HEIR ? '_G' : host}[...]`, place);
  };

  // at: the expression begins there or behind it
  const look = (e, at) => {
    const place = e.p === undefined ? at : e.p; // the parser gives no place to the name in `function os.execute()`
    named(e, place);
    switch (e.t) {
      case 'str': texts(e.v, tokens.find(e.v, at)); return;
      case 'interp':
        composed(e, e.parts.map(x => (typeof x === 'string' ? [{ t: 'str', v: x, p: place }, place] : [x, place])));
        return;
      case 'func': visit(e.body); return;
      case 'index': {
        const what = methodOf(e.o, textOf(e.k));
        if (what) add(what, textOf(e.k), place, originOf(what, textOf(e.k), e, 1));
        look(e.o, at);
        look(e.k, place);
        return;
      }
      case 'call':
        // Roblox: the number of a module that somebody has uploaded
        for (const { f, args } of calls.made(e)) {
          const numbers = args[0] && paths.of(f) === 'require' ? origins.module(args[0]) : null;
          if (numbers) add('code', `require(${numbers.join(' or ')})`, e.p, origins.of('require', args[0]));
        }
        look(e.f, at);
        if (paths.of(e.f) === 'string.format') composed(e, e.a.map(x => [x, e.p]));
        else for (const x of e.a) look(x, e.p);
        return;
      case 'method': {
        const what = methodOf(e.o, e.name);
        if (what) add(what, e.name, e.p, what === 'code' && e.a[0] ? origins.of(e.name, e.a[0]) : undefined);
        if (e.name === 'format') { composed(e, [[e.o, at], ...e.a.map(x => [x, e.p])]); return; }
        look(e.o, at);
        for (const x of e.a) look(x, e.p);
        return;
      }
      case 'bin': {
        const parts = [], open = [[e, at]];
        while (open.length) {
          const [x, from] = open.pop(), { t, op, l, r, p } = unparen(x);
          if (t === 'bin' && op === '..') open.push([r, p], [l, from]); else parts.push([x, from]);
        }
        if (parts.length > 1) { composed(e, parts); return; }
        look(e.l, at);
        look(e.r, e.p);
        return;
      }
      default: eachSub(e, x => look(x, at));
    }
  };
  const visit = list => {
    for (const s of list) {
      if (s.t === 'localin') for (const b of s.vs) named(paths.fields.get(b), s.p);
      eachExpr(s, e => look(e, s.p));
      eachBody(s, visit);
    }
  };
  visit(own);
  const told = new Map(); // script -> the ways in which it was looked at
  for (const { scripts, place } of loaders) { // those of the scripts inside come behind them
    for (const { script, isShared, hasEnvironment } of scripts) {
      const way = `${isShared} ${hasEnvironment}`, ways = told.get(script) || new Set();
      if (ways.has(way)) continue;
      told.set(script, ways.add(way));
      outer = place;
      isSure = !hasEnvironment && !(isShared && paths.facts.globals.has('setfenv'));
      if (isShared) visit(script.main.body);
      else for (const f of search(script.text, dialect, levels - 1)) add(f.what, f.name, place, f.from);
    }
  }
  // it makes tables writable, but only those of getrawmetatable belong to somebody else
  if (!metatables) for (const name of ['setreadonly', 'make_writeable']) found.delete(`change ${name}`);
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
    const lines = source.trimEnd().split('\n').length;
    report = {
      ...error.report, profile: null, dialect: null, virtualised: false, unprotected: true,
      functions: 0, complete: 0, incomplete: 0, failures: [], lines,
    };
  }
  report.findings = findingsOf(source, report.dialect || 'any');
  return { report };
}

module.exports = { inspectScript, findingsOf };
