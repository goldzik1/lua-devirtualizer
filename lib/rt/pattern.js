// Not strict on purpose, see where.js.
// Lua patterns. Most of them translate to JS regular expressions, which are far faster than interpreting the pattern;
// %b, and everything malformed, goes to a port of the reference matcher (which also reports the errors).
const { LuaError } = require('./value');
const limits = require('./limits');

// A pattern tries all ways to share the text between its quantifiers. With ".*.*.*.*.*.*.*.*#" and a line of text that takes longer than anybody
// waits: authors write it to freeze a host, and nothing can stop a regular expression. If there may be more tries than this, the reference matcher
// does the work. It counts its steps like the loops of a program do.
const TRIES = 2 ** 20, FEW = 10; // FEW: '?' without any other quantifier, each doubles the tries for one place in the text

// ---- character classes, as 256 entry tables ----
const CLASS_TEST = {
  a: c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
  c: c => c < 32 || c === 127,
  d: c => c >= 48 && c <= 57,
  g: c => c > 32 && c < 127,
  l: c => c >= 97 && c <= 122,
  p: c => (c > 32 && c < 48) || (c > 57 && c < 65) || (c > 90 && c < 97) || (c > 122 && c < 127),
  s: c => c === 32 || (c >= 9 && c <= 13),
  u: c => c >= 65 && c <= 90,
  w: c => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
  x: c => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102),
  z: c => c === 0,
};
const CLASSES = new Map(); // char code of the class letter -> Uint8Array(256)
for (const [k, test] of Object.entries(CLASS_TEST)) {
  const t = Uint8Array.from({ length: 256 }, (_, c) => +test(c));
  CLASSES.set(k.charCodeAt(0), t);
  CLASSES.set(k.toUpperCase().charCodeAt(0), t.map(x => 1 - x));
}
const PERCENT = 37, OPEN = 91, CLOSE = 93, CARET = 94, MINUS = 45;

// does character c match the class letter cl (behind a %)
function inClass(c, cl) {
  const t = CLASSES.get(cl);
  return t === undefined ? c === cl : t[c] === 1;
}

// p[q] is behind the first character of a single character class; returns the index behind the class
function classEnd(p, q) {
  const c = p.charCodeAt(q++);
  if (c === PERCENT) {
    if (q >= p.length) throw new LuaError("malformed pattern (ends with '%')");
    return q + 1;
  }
  if (c === OPEN) {
    if (p.charCodeAt(q) === CARET) q++;
    do { // a ] right at the start is an ordinary member
      if (q >= p.length) throw new LuaError("malformed pattern (missing ']')");
      if (p.charCodeAt(q++) === PERCENT) q++;
    } while (p.charCodeAt(q) !== CLOSE);
    return q + 1;
  }
  return q;
}

// p[q] = '[', p[e] = its ']'
function inSet(c, p, q, e) {
  let positive = true;
  if (p.charCodeAt(q + 1) === CARET) { positive = false; q++; }
  while (++q < e) {
    const x = p.charCodeAt(q);
    if (x === PERCENT) {
      q++;
      if (inClass(c, p.charCodeAt(q))) return positive;
    } else if (p.charCodeAt(q + 1) === MINUS && q + 2 < e) {
      if (x <= c && c <= p.charCodeAt(q + 2)) return positive;
      q += 2;
    } else if (x === c) return positive;
  }
  return !positive;
}

// ---- translation to RegExp ----
const hex = c => '\\x' + c.toString(16).padStart(2, '0');
function setSource(test) {
  let s = '';
  for (let c = 0; c < 256; c++) {
    if (!test(c)) continue;
    const from = c;
    while (c < 255 && test(c + 1)) c++;
    s += from === c ? hex(from) : `${hex(from)}-${hex(c)}`;
  }
  return s;
}

// -> { src, ncap, kinds: what the captures are, positions: is one of them a position, loops, options: numbers of quantifiers } or null.
// The expression has the flags g or y, set by the caller.
function translate(p) {
  let q = 0, src = '', ncap = 0, positions = false, loops = 0, options = 0;
  const open = [], kinds = [], done = [];
  if (p[0] === '^') q = 1;
  while (q < p.length) {
    const c = p[q];
    if (c === '(') {
      if (p[q + 1] === ')') { src += '()'; kinds[ncap] = 'pos'; done[ncap] = true; positions = true; q += 2; } else { src += '('; kinds[ncap] = 'str'; open.push(ncap); q++; }
      ncap++;
      continue;
    }
    if (c === ')') { if (!open.length) return null; done[open.pop()] = true; src += ')'; q++; continue; }
    if (c === '$' && q + 1 === p.length) { src += '$'; q++; continue; }
    if (c === '%') {
      const x = p[q + 1];
      if (x === 'b') return null;
      if (x === 'f') {
        if (p[q + 2] !== '[') return null;
        const s = q + 2, e = classEnd(p, s), test = ch => inSet(ch, p, s, e - 1), set = setSource(test);
        // both ends of the subject count as "\0"
        if (test(0)) src += `(?<=[^${set}])(?=[${set}]|$)`;
        else src += set ? `(?<![${set}])(?=[${set}])` : '(?!)';
        q = e;
        continue;
      }
      if (x >= '0' && x <= '9') {
        if (!done[+x - 1] || kinds[+x - 1] === 'pos') return null;
        src += `(?:\\${x})`;
        q += 2;
        continue;
      }
    }
    const e = classEnd(p, q);
    if (c === '.') src += '[^]';
    else if (c === '%' || c === '[') {
      const from = q;
      const set = setSource(c === '%' ? ch => inClass(ch, p.charCodeAt(from + 1)) : ch => inSet(ch, p, from, e - 1));
      src += set ? `[${set}]` : '(?!)';
    } else src += hex(p.charCodeAt(q));
    q = e;
    const r = p[q];
    if (r !== '*' && r !== '+' && r !== '?' && r !== '-') continue;
    src += r === '-' ? '*?' : r;
    q++;
    if (r === '?') options++; else loops++;
  }
  if (open.length || ncap > MAX_CAPTURES) return null;
  return { src, ncap, kinds, positions, loops, options };
}

// ---- reference matcher ----
const MAX_CAPTURES = 32;
/** The first match at or behind `from`, only at `from` for anchored patterns. */
function reference(s, p, from, anchored) {
  const L = s.length, P = p.length, cap = [];
  const single = (i, q, e) => {
    if (i >= L) return false;
    const c = s.charCodeAt(i), x = p.charCodeAt(q);
    switch (x) {
      case 46: return true;
      case PERCENT: return inClass(c, p.charCodeAt(q + 1));
      case OPEN: return inSet(c, p, q, e - 1);
      default: return x === c;
    }
  };
  let depth = 0;
  function match(i, q) {
    if (++depth > 6000) throw new LuaError('pattern too complex');
    try {
      for (;;) {
        if (--limits.n < 0) limits.out();
        if (q === P) return i;
        const c = p[q];
        if (c === '(') {
          const pos = p[q + 1] === ')';
          if (cap.length >= MAX_CAPTURES) throw new LuaError('too many captures');
          cap.push({ s: i, l: pos ? -2 : -1 });
          const r = match(i, q + (pos ? 2 : 1));
          if (r < 0) cap.pop();
          return r;
        }
        if (c === ')') {
          let l = cap.length - 1;
          while (l >= 0 && cap[l].l !== -1) l--;
          if (l < 0) throw new LuaError('invalid pattern capture');
          cap[l].l = i - cap[l].s;
          const r = match(i, q + 1);
          if (r < 0) cap[l].l = -1;
          return r;
        }
        if (c === '$' && q + 1 === P) return i === L ? i : -1;
        if (c === '%') {
          const x = p[q + 1];
          if (x === 'b') {
            if (q + 3 >= P) throw new LuaError("malformed pattern (missing arguments to '%b')");
            const a = p.charCodeAt(q + 2), b = p.charCodeAt(q + 3);
            if (i >= L || s.charCodeAt(i) !== a) return -1;
            let n = 1, j = i + 1;
            for (; j < L; j++) {
              const ch = s.charCodeAt(j);
              if (ch === b) { if (--n === 0) break; } else if (ch === a) n++;
            }
            limits.n -= j - i;
            if (j >= L) return -1;
            i = j + 1;
            q += 4;
            continue;
          }
          if (x === 'f') {
            q += 2;
            if (p[q] !== '[') throw new LuaError("missing '[' after '%f' in pattern");
            const e = classEnd(p, q);
            const prev = i === 0 ? 0 : s.charCodeAt(i - 1), cur = i < L ? s.charCodeAt(i) : 0;
            if (inSet(prev, p, q, e - 1) || !inSet(cur, p, q, e - 1)) return -1;
            q = e;
            continue;
          }
          if (x >= '0' && x <= '9') {
            const cc = cap[+x - 1];
            if (!cc || cc.l === -1) throw new LuaError(`invalid capture index %${x}`);
            const text = cc.l === -2 ? '' : s.substr(cc.s, cc.l);
            limits.n -= text.length;
            if (!s.startsWith(text, i)) return -1;
            i += text.length;
            q += 2;
            continue;
          }
        }
        const e = classEnd(p, q), r = p[e];
        if (r === '?') {
          if (single(i, q, e)) { const x = match(i + 1, e + 1); if (x >= 0) return x; }
          q = e + 1;
        } else if (r === '+' || r === '*') {
          let n = 0;
          while (single(i + n, q, e)) n++;
          limits.n -= n;
          for (const min = r === '+' ? 1 : 0; n >= min; n--) { const x = match(i + n, e + 1); if (x >= 0) return x; }
          return -1;
        } else if (r === '-') {
          for (;;) {
            const x = match(i, e + 1);
            if (x >= 0) return x;
            if (single(i, q, e)) i++; else return -1;
          }
        } else {
          if (!single(i, q, e)) return -1;
          i++;
          q = e;
        }
      }
    } finally { depth--; }
  }
  const text = c => { if (c.l === -1) throw new LuaError('unfinished capture'); return c.l === -2 ? c.s + 1 : s.substr(c.s, c.l); };
  for (let start = from; start <= (anchored ? from : L); start++) {
    const end = match(start, anchored ? 1 : 0);
    if (end >= 0) return { start, end, caps: cap.map(text) };
  }
  return null;
}

// ---- matcher objects ----
// exec(s, from): the first match at or behind `from` (only at `from` for anchored patterns) -> { start, end, caps } | null
class Matcher {
  constructor(p) {
    this.p = p;
    this.anchored = p[0] === '^';
    let t = null;
    try {
      if (p.length <= 2000) t = translate(p);
    } catch (e) {
      if (!(e instanceof LuaError)) throw e; // a malformed end does no harm when no match gets there
    }
    this.re = null;
    if (t) {
      this.re = new RegExp(t.src, (this.anchored ? 'y' : 'g') + (t.positions ? 'd' : ''));
      this.kinds = t.positions ? t.kinds : null;
      this.ncap = t.ncap;
      this.loops = t.loops;
      this.options = t.options;
    }
  }

  /** Is the regular expression done with n characters soon, whatever they are? */
  isQuick(n) {
    const { loops, options } = this;
    return loops === 0 ? options <= FEW : 2 ** options * (n + 1) ** (this.anchored ? loops : loops + 1) <= TRIES;
  }

  exec(s, from) {
    const re = this.re;
    if (re !== null && this.isQuick(s.length - from)) {
      re.lastIndex = from;
      const m = re.exec(s);
      if (m === null) return null;
      const start = m.index, caps = [];
      if (this.kinds === null) for (let i = 1; i < m.length; i++) caps.push(m[i]);
      else for (let i = 1; i < m.length; i++) caps.push(this.kinds[i - 1] === 'pos' ? m.indices[i][0] + 1 : m[i]);
      return { start, end: start + m[0].length, caps };
    }
    return reference(s, this.p, from, this.anchored);
  }
}

let cache = new Map();
function matcher(p) {
  let m = cache.get(p);
  if (m === undefined) {
    if (cache.size > 500) cache = new Map();
    cache.set(p, m = new Matcher(p));
  }
  return m;
}

module.exports = { matcher };
