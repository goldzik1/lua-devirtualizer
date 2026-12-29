'use strict';
/*
 * Where code that a script loads comes from, as a short text: the address of a request, a file, the event whose sender decides, an asset, or the
 * script itself. Values are followed by values.js; what is not known for sure gives no answer, and unknown parts of an address are written as an
 * ellipsis. The answer consists of bytes like all texts of a script, so the ellipsis is written in UTF-8.
 */
const { unparen } = require('../dec/naming/nodes');
const { Values, LEAF } = require('./values');
const { Closed } = require('./closed');
const { textOf } = require('./paths');
const { REQUESTS, REQUEST_METHODS } = require('./requests');

const words = text => new Set(text.trim().split(/\s+/));

const SCRIPT = 'text in the script', BUILT = 'text built at run time';
const GAP = '\u2026', GAP_BYTES = '\xe2\x80\xa6';
// in a text: what the variable had before, `url = url .. key` in a loop; nr says which of the expressions that are looked at just now
const itself = nr => `\u21ba${String.fromCharCode(0xe000 + nr)}`, ITSELF = /\u21ba[\ue000-\uf8ff]?/g;
const LONGEST = 300, SHOWN = 3; // characters of an address, places in one answer

const FILES = words('readfile io.open io.lines file.Read');
const FILE_LOADERS = words('loadfile dofile package.loadlib ffi.load');
const ASSETS = words('GetObjects LoadAsset');
const EVENTS = words('AddEventHandler RegisterNetEvent RegisterServerEvent');
const DECODERS = /(?:^|[._])(?:json_?decode|decode|parse|base64_?decode|b64decode|decrypt|decompress|lz4decompress|inflate)$/i;

// methods and functions of texts: which arguments their result is made of
const SOURCES = { sub: [0], gsub: [0, 2], lower: [0], upper: [0], reverse: [0], match: [0], rep: [0, 2] };
// methods that give a part of an answer, of a file or of an asset
const PARTS = words('GetAttribute FindFirstChild FindFirstChildOfClass FindFirstChildWhichIsA WaitForChild GetChildren Clone read lines json text');
const NO_TEXT = words('StatusCode StatusMessage Success Headers status status_code success headers');
const ADDRESSES = [...words('Url url URL')]; // fields of a request, every host reads another one
const DETOURS = [...words('host port scheme path params query uri proxy create')]; // fields that count more than the address in LuaSocket

const isOutside = list => Boolean(list) && list.some(x => x !== SCRIPT && x !== BUILT);
const union = lists => [...new Set(lists.flat())];

/** Of several texts what they have in common: "https://a.example/…" */
function common(texts) {
  let from = 0, to = 0;
  const [first] = texts, shortest = Math.min(...texts.map(t => t.length));
  while (from < shortest && texts.every(t => t[from] === first[from])) from++;
  while (to < shortest - from && texts.every(t => t[t.length - 1 - to] === first[first.length - 1 - to])) to++;
  // no half characters
  while (from > 0 && /[\x80-\xbf]/.test(first[from] || '')) from--;
  while (to > 0 && /[\x80-\xbf]/.test(first[first.length - to])) to--;
  return tidy(first.slice(0, from) + GAP + first.slice(first.length - to));
}
const tidy = text => text.replace(/\u2026{2,}/g, GAP);
const cut = text => (text.length > LONGEST ? text.slice(0, LONGEST).replace(/[\xc0-\xff]?[\x80-\xbf]*$/, '') + GAP : text);

const quoted = text => `"${text.replace(/["\\]/g, '\\$&')}"`;
const BARE = /^[a-z][a-z\d+.-]*:\/\/[^\s"\\]+$/i;

function few(texts) {
  texts = [...new Set(texts)];
  if (texts.includes(GAP)) return [GAP];
  return texts.length > SHOWN ? [common(texts)] : texts;
}

class Origins {
  constructor(main, paths) {
    this.paths = paths;
    this.values = new Values(main, paths);
    this.closed = new Closed(this.values, main);
  }

  /** Where the code comes from that a loader gets as its argument; undefined when that is not known. */
  of(loader, argument) {
    const list = this.values.ask(() => {
      if (loader === 'require' || ASSETS.has(loader)) return this.asset(argument, null, true);
      return FILE_LOADERS.has(loader) ? this.file([argument], null, true) : this.origin(argument, null);
    });
    if (!list || !list.length) return undefined;
    const outside = list.filter(x => x !== SCRIPT && x !== BUILT && x !== GAP);
    const places = outside.length ? outside : list.includes(BUILT) ? [BUILT] : [SCRIPT], shown = places.slice(0, SHOWN);
    while (shown.length > 1 && shown.join('').length > LONGEST) shown.pop();
    const isAll = shown.length === places.length && !list.includes(GAP);
    return (shown.join(' or ') + (isAll ? '' : ` or ${GAP}`)).replace(/\u2026/g, GAP_BYTES);
  }

  /** The number of the module that require() loads, as text: null when it is a name or an object, or when it is not known. */
  module(argument) {
    const e = unparen(argument), texts = e.t === 'str' ? null : this.values.ask(() => this.texts(e, null));
    return texts && texts.length && texts.every(text => /^\d+$/.test(text)) ? texts : null;
  }

  // ---- places ----
  // They are lists: a value can have several, and GAP among them stands for one that is not known. null: not known, []: no text, such as nil

  origin(e, env, i = 0) {
    e = unparen(e);
    if (!e) return [];
    const { values } = this;
    return values.inside(e, env, () => [], () => {
      const next = values.follow(e, env, i);
      if (next === LEAF) return this.leaf(e, env, i);
      const list = next && this.either(next);
      return list || (e.t === 'call' || e.t === 'method' ? this.computed(e, env) : null);
    });
  }

  /** Of one of the values that follow() and elements() give. */
  originOf({ e, env, i, handler, part }) {
    if (part) return this.partOf(part.o, env);
    return handler ? this.handed(handler) : this.origin(e, env, i);
  }

  /** The value is one of them. The text of an error can be unknown beside an answer: `error("HTTP " .. status)` */
  either(values) {
    const lists = [], errors = [];
    for (const value of values) {
      const list = this.originOf(value);
      if (!list && !value.isError) return null;
      if (list) lists.push(list); else errors.push([GAP]);
    }
    return !errors.length ? union(lists) : lists.some(isOutside) ? union([...lists, ...errors]) : null;
  }

  /** The value is made of all of them: what comes from outside is worth telling, even beside parts that are not known. */
  mix(lists) {
    const outside = lists.filter(isOutside);
    if (outside.length) return union([...outside, lists.includes(null) ? [GAP] : []]).filter(x => x !== SCRIPT && x !== BUILT);
    if (lists.includes(null)) return null;
    const all = union(lists);
    return all.includes(BUILT) ? [BUILT] : all;
  }

  leaf(e, env, i) {
    switch (e.t) {
      case 'nil': case 'true': case 'false': return [];
      case 'num': return [SCRIPT];
      case 'str': return e.v === '' ? [] : [SCRIPT];
      case 'bin': return e.op === '..' ? this.mix(this.operands(e).map(x => this.origin(x, env))) : null;
      case 'interp': return this.mix(e.parts.map(x => (typeof x === 'string' ? [SCRIPT] : this.origin(x, env))));
      case 'index': return NO_TEXT.has(textOf(e.k)) ? null : this.partOf(e.o, env);
      case 'call': case 'method': return this.result(e, env, i);
    }
    return null;
  }

  operands(e) {
    const list = [], open = [e];
    while (open.length) {
      const x = unparen(open.pop());
      this.values.step();
      if (x.t === 'bin' && x.op === '..') open.push(x.r, x.l); else list.push(x);
    }
    return list;
  }

  partOf(e, env) {
    const list = this.origin(e, env);
    return isOutside(list) ? list : null;
  }

  /** The result of a function that is not one of the script, or not always: `local request = request or function(o) ... end` */
  result(e, env, i) {
    const list = this.resultOf(e, env, i);
    if (!isOutside(list)) return list;
    const name = e.t === 'method' ? e.name : this.methodAt(unparen(e.f));
    const isOwnToo = (name && this.values.tables.isMethodHooked(name)) || (e.t === 'call' && this.canBeOwn(e.f, env));
    return isOwnToo ? union([list, [GAP]]) : list;
  }

  /** Is one of the functions that it can be written in the script? */
  canBeOwn(f, env, depth = 0) {
    f = unparen(f);
    this.values.step();
    if (!f || depth > 20 || f.t === 'func') return Boolean(f) && f.t === 'func';
    const next = ['local_', 'global', 'index', 'bin', 'ifexp'].includes(f.t) ? this.values.follow(f, env, 0) : null;
    return Array.isArray(next) && next.some(x => x.e && !x.i && this.canBeOwn(x.e, x.env, depth + 1));
  }

  resultOf(e, env, i) {
    const names = [...this.paths.all(e.t === 'call' ? e.f : null)], is = set => names.some(name => set.has(name));
    if (e.t === 'method' ? this.isOwnMethod(e.o, e.name) : names.some(name => this.values.tables.isReplaced(name))) return this.computed(e, env);
    if (names.length === 1 && names[0] === 'error') return [];
    if (e.t === 'method' ? this.isRequestMethod(e.o, e.name) : is(REQUESTS)) {
      const body = names.includes('PerformHttpRequestAwait') ? 1 : 0; // that one gives the status first
      return i === body ? this.address(e.a[0], env) : null;
    }
    const f = e.t === 'call' ? unparen(e.f) : null, name = this.methodAt(f);
    if (name) return i === 0 ? (ASSETS.has(name) ? this.asset(e.a[1], env) : this.address(e.a[1], env)) : null;
    if (i !== 0) return null;
    if (e.t === 'method' && ASSETS.has(e.name)) return this.asset(e.a[0], env);
    if (is(FILES)) return this.file([e.a[0]], env);
    if (names.includes('LoadResourceFile')) return this.file([e.a[1], e.a[0]], env);
    if (e.t === 'method' && PARTS.has(e.name)) return this.partOf(e.o, env);
    return this.made(e, env, names) || this.computed(e, env);
  }

  /** Can it be a method of the script that only has the name of one of the host? */
  isOwnMethod(object, name) {
    const { tables } = this.values, path = this.paths.of(object);
    if (path === 'setmetatable()') return true;
    return tables.methods.has(name) && !(/^(?:game|HttpService)$/.test(path || '') && !tables.isReplaced(path) && !tables.globals.has(path));
  }

  isRequestMethod(object, name) {
    return REQUEST_METHODS.has(name) && (name !== 'GetAsync' || /(?:^|\.)HttpService$/.test(this.paths.of(object) || ''));
  }

  /** "HttpGet" for game.HttpGet, also when it is in a variable: a method whose object is the first argument of the call. */
  methodAt(f, depth = 0) {
    if (!f || depth > 20) return null;
    if (f.t === 'local_') {
      const v = this.values.facts.vars.get(f.b), { defs, first } = v ? this.values.flow.reaching(v, f, n => this.values.step(n)) : { defs: [] };
      const names = defs.filter(d => d.e && d.e.t !== 'nil').map(d => this.methodAt(unparen(d.e), depth + 1));
      return names.length && !(first && v.role === 'param') && names.every(name => name === names[0]) ? names[0] : null;
    }
    if (f.t === 'call' && this.paths.isWrapper(f.f)) return this.methodAt(unparen(f.a[0]), depth + 1);
    const name = f.t === 'index' ? textOf(f.k) : null;
    return name && (ASSETS.has(name) || this.isRequestMethod(f.o, name)) && !this.isOwnMethod(f.o, name) ? name : null;
  }

  /** Texts that are made of others: null when it is another function. */
  made(e, env, names) {
    const own = e.t === 'method' ? e.name : (/^string\.(\w+)$/.exec(names[0]) || [])[1], args = this.values.argumentsOf(e);
    if (own ? this.isChanged('string', own) : names[0] === 'table.concat' && this.isChanged('table', 'concat')) return null;
    if (own === 'format') return this.mix(this.values.spread(args, env).map(x => this.originOf(x)));
    if (Object.hasOwn(SOURCES, own || '')) return this.changed(this.mix(SOURCES[own].map(k => this.given(this.values.at(args, k, env)))));
    if (names[0] === 'table.concat') {
      const list = this.values.elements(e.a[0], env);
      return list && this.changed(this.mix([...list, this.values.at(e.a, 1, env)].map(x => this.originOf(x))));
    }
    if (!DECODERS.test(own || names[0] || '')) return null;
    const list = this.mix(e.a.map(x => this.origin(x, env)));
    return isOutside(list) ? list : null;
  }

  /** Can the script have put a function of its own into a library of the host? */
  isChanged(library, name) {
    const own = this.values.field(`G${library}`, name, null);
    return !own || own.length > 0 || this.values.tables.isReplaced(`${library}.${name}`);
  }

  changed(list) { return list && (isOutside(list) || !list.length ? list : [BUILT]); }

  /** The last resort for a call: a decoder of the script, whose steps nobody can follow, but which only knows what it is given. */
  computed(e, env) {
    const f = this.values.functionOf(e, env);
    if (this.closed.test(e)) return [BUILT];
    if (!f || !this.closed.test(f.node)) return null;
    // a method is also given its object; what the function does not use does not count
    const used = this.values.argumentsOf(e).filter((_, k) => !f.params[k] || f.params[k].uses.length);
    return this.changed(this.mix(used.map(x => this.given({ e: x, env }))));
  }

  /** An argument: a table or function that the script has made by itself puts nothing from outside into the result. */
  given(value) { return this.originOf(value) || (value.e && !value.i && this.closed.test(value.e) ? [SCRIPT] : null); }

  /** An argument that the host gives to a function: the answer of a request, or what the sender of an event wants. */
  handed({ node, at, k }) {
    if (!node) return null;
    if (at === 'sink') return this.requested(node);
    if (node.t === 'index') return textOf(node.k) === 'OnServerInvoke' && k === 0 ? null : this.event(this.nameOf(node.o));
    if (node.t === 'method') {
      const signal = /^(?:Connect|connect|Once)$/.test(node.name) ? unparen(node.o) : null;
      const name = signal && signal.t === 'index' ? textOf(signal.k) : null;
      if (name === 'OnMessage' && k === 0) return this.partOf(signal.o, null);
      return name === 'OnClientEvent' || (name === 'OnServerEvent' && k > 0) ? this.event(this.nameOf(signal.o)) : null;
    }
    const names = this.values.tables.hostNames(node.f);
    if (names.some(name => EVENTS.has(name)) && at === 1) return this.event(this.texts(node.a[0], null));
    if (names.includes('PerformHttpRequest') && at === 1 && k === 1) return this.address(node.a[0], null);
    if (k === 0 && names.includes(at === 1 ? 'http.Fetch' : at === 2 ? 'http.Post' : '')) return this.address(node.a[0], null);
    return null;
  }

  /** The names that an object of Roblox can have: ReplicatedStorage.Run, ReplicatedStorage:WaitForChild("Run") */
  nameOf(e, depth = 0) {
    e = unparen(e);
    if (!e || depth > 20) return [GAP];
    if (e.t === 'local_') return this.nameOf(this.paths.aliases.get(e.b), depth + 1);
    if (e.t === 'index' && textOf(e.k) !== null) return [e.k.v];
    return e.t === 'method' && /^(?:WaitForChild|FindFirstChild)$/.test(e.name) ? this.texts(e.a[0], null) : [GAP];
  }

  event(names) { return this.named(names, 'an event', name => `event ${quoted(name)}`); }

  /** needed: only when something about the file is known */
  file([file, resource], env, needed = false) {
    const owners = resource ? this.texts(resource, env).filter(x => !x.includes(GAP)) : [];
    const owner = owners.length === 1 ? ` of resource ${quoted(owners[0])}` : '';
    return this.named(this.texts(file, env), needed ? null : 'a file', name => `file ${quoted(name)}${owner}`);
  }

  asset(e, env, needed = false) {
    const number = id => id.replace(/^(?:rbxassetid:\/\/|https?:\/\/www\.roblox\.com\/asset\/?\?id=)/i, '');
    const written = id => (/^[\w\u2026]+$/.test(id) ? id : quoted(id));
    return this.named(this.texts(e, env), needed ? null : 'an asset', id => `asset ${written(number(id))}`);
  }

  /** The answer of a request that writes it into a list. */
  requested(node) { return this.values.tables.hostNames(node.f).some(name => REQUESTS.has(name)) ? this.address(node.a[0], null) : null; }

  /** e: the address or a table with the parts of the request */
  address(e, env) {
    const { values } = this, table = e && values.tableOf(e, env);
    const fields = names => names.map(key => values.fieldOf(table, key));
    const isDirect = table && fields(DETOURS).every(list => list && !list.length), given = isDirect ? fields(ADDRESSES) : [];
    const parts = given.includes(null) ? [] : given.flat();
    const texts = table ? (parts.length ? few(parts.flatMap(x => this.texts(x.e, x.env))) : [GAP]) : this.texts(e, env);
    return this.named(texts, 'a web request', x => (BARE.test(x) ? x : `a web request to ${quoted(x)}`));
  }

  /** The script chooses the names: they are written so that none of them looks like another answer. */
  named(texts, unknown, write) {
    const list = texts.map(text => (/[\w\x80-\xff]/.test(text.replace(/^(?:https?|rbxassetid):\/\//i, '')) ? write(text) : unknown));
    return list.includes(null) ? null : list.length ? union(list) : unknown && [unknown];
  }

  // ---- texts ----

  /** The texts an expression can have, at most three; parts that are not known are gaps. */
  texts(e, env, i) { return this.textsOf(e, env, i).map(text => tidy(text.replace(ITSELF, GAP))); }

  textsOf(e, env, i = 0) {
    e = unparen(e);
    if (!e || e.t === 'nil') return [];
    const { values } = this;
    return values.inside(e, env, nr => [itself(nr)], nr => {
      const next = values.follow(e, env, i);
      if (next === LEAF) return few(this.extended(this.textsOfLeaf(e, env).map(cut), itself(nr)));
      if (!next) return [GAP];
      const texts = [];
      for (const x of next) {
        texts.push(...(x.handler || x.part ? [GAP] : this.textsOf(x.e, x.env, x.i)));
        if (texts.includes(GAP)) return [GAP];
      }
      return few(this.extended(texts, itself(nr)));
    });
  }

  /** "https://a.example/" that a loop adds something to: "https://a.example/…" */
  extended(texts, before) {
    const first = texts.filter(text => !text.includes(before)), later = texts.filter(text => text.includes(before) && text !== before);
    if (!first.length || !later.length) return first.length ? first : texts;
    return later.every(text => text.startsWith(before)) ? first.map(text => tidy(text + GAP)) : [GAP];
  }

  textsOfLeaf(e, env) {
    if (e.t === 'str') return [e.v];
    if (e.t === 'num') return [String(e.v)];
    if (e.t === 'interp') return this.joined(e.parts.map(x => (typeof x === 'string' ? [x] : this.textsOf(x, env))));
    if (e.t === 'bin' && e.op === '..') return this.joined(this.operands(e).map(x => this.textsOf(x, env)));
    const isFormat = e.t === 'method' ? e.name === 'format' : e.t === 'call' && this.values.tables.hostName(e.f) === 'string.format';
    return isFormat ? this.formatted(this.values.argumentsOf(e), env) : [GAP];
  }

  /** One text of every list, in all combinations. */
  joined(lists) {
    let texts = [''];
    for (const list of lists) {
      const next = list.length ? list : [GAP];
      texts = few(texts.flatMap(a => next.map(b => cut(tidy(a + b)))));
      if (texts.every(text => text.length > LONGEST)) break;
    }
    return texts;
  }

  formatted([format, ...args], env) {
    const formats = this.textsOf(format, env);
    if (formats.length !== 1) return [GAP];
    let k = 0;
    return this.joined(formats[0].split(/(%[-+ #0]*\d*(?:\.\d+)?[a-zA-Z%])/).map((part, nr) => {
      if (nr % 2 === 0) return [part];
      if (part === '%%') return ['%'];
      const arg = args[k++];
      return part === '%s' || part === '%d' ? this.textsOf(arg, env) : [GAP];
    }));
  }
}

module.exports = { Origins, OWN: new Set([SCRIPT, BUILT]) };
