'use strict';
/*
 * Splits Lua source into coloured pieces, for reading and not for running it.
 *
 *   tokens(source, dialect) -> [{ k, p, e }]   source.slice(p, e) of all of them, one behind the other, is the source again
 *     k  'space' 'comment' 'string' 'number' 'keyword' 'name' 'symbol'
 *
 * lex() of ../lang/parser.js has no comments and refuses text with a mistake in it. This one takes every text: what it does not know is a symbol,
 * and a string that is not closed ends with its line. Otherwise its pieces end where those of lex() do. Of an interpolated string the texts are
 * strings and what is between them are tokens as usual.
 */
const { KEYWORDS } = require('../lang/parser');

const KEYWORD = new Set(KEYWORDS);
const SPACE = /\s+/y, NAME = /[A-Za-z_\x80-\xff][\w\x80-\xff]*/y;
const NUMBER = /0[xX](?:[pP][+-]|\.(?!\.)|\w)*|\.?\d(?:[eE][+-]|\.(?!\.)|\w)*/y;
const SYMBOL = /\.\.[.=]?|\/\/=?|<<=?|>>=?|[=~<>+\-*/%^&|]=|::|->|[^]/y;
const LONG = /\[(=*)\[/y, LINE = /[^\r\n]*/y, BLOCK = /\/\*|\*\//g;

const endOf = (pattern, source, p) => {
  pattern.lastIndex = p;
  return pattern.test(source) ? pattern.lastIndex : p;
};

/** Behind the long bracket that begins at p; p when none does. One that is never closed goes on to the end. */
function longEnd(source, p) {
  const start = endOf(LONG, source, p);
  if (start === p) return p;
  const close = source.indexOf(`]${'='.repeat(start - p - 2)}]`, start);
  return close < 0 ? source.length : close + start - p;
}

/** Behind the quote that ends a string, for a string whose text begins at p. In an interpolated one also behind the `{` of an expression. */
function stringEnd(source, p, quote, isInterpolated = false) {
  for (let i = p; i < source.length; i++) {
    const c = source[i];
    if (c === quote || (isInterpolated && c === '{')) return i + 1;
    if (c === '\n') return i;
    if (c !== '\\') continue;
    i++;
    if (source[i] === 'u' && source[i + 1] === '{') i++; // no expression
    else if (source[i] === 'z') i = endOf(SPACE, source, i + 1) - 1;
    else if (source[i] === '\r' && source[i + 1] === '\n') i++;
  }
  return source.length;
}

function commentEnd(source, p) {
  const long = longEnd(source, p + 2);
  return long > p + 2 ? long : endOf(LINE, source, p);
}

/** Behind a comment of CfxLua, which can have others inside of it */
function blockEnd(source, p) {
  BLOCK.lastIndex = p;
  let depth = 0;
  for (let found; (found = BLOCK.exec(source));) {
    depth += found[0] === '/*' ? 1 : -1;
    if (!depth) return BLOCK.lastIndex;
  }
  return source.length;
}

function tokens(source, dialect) {
  const found = [], open = []; // open: braces inside of the expression, for every interpolated string around this place
  const quotes = dialect === 'cfx' ? '"\'`' : '"\'';
  let p = 0;
  const push = (k, e) => {
    found.push({ k, p, e });
    p = e;
  };
  const interpolated = () => {
    const e = stringEnd(source, p + 1, '`', true);
    if (source[e - 1] === '{') open.push(0);
    push('string', e);
  };
  if (source.startsWith('\xef\xbb\xbf')) push('space', 3);
  if (source[p] === '#') push('comment', endOf(LINE, source, p));
  while (p < source.length) {
    const c = source[p];
    let e;
    if ((e = endOf(SPACE, source, p)) > p) push('space', e);
    else if ((e = endOf(NAME, source, p)) > p) push(KEYWORD.has(source.slice(p, e)) ? 'keyword' : 'name', e);
    else if ((e = endOf(NUMBER, source, p)) > p) push('number', e);
    else if (c === '-' && source[p + 1] === '-') push('comment', commentEnd(source, p));
    else if (c === '/' && source[p + 1] === '*') push('comment', blockEnd(source, p));
    else if (quotes.includes(c)) push('string', stringEnd(source, p + 1, c));
    else if (c === '`') interpolated();
    else if (c === '[' && (e = longEnd(source, p)) > p) push('string', e);
    else if (c === '}' && open[open.length - 1] === 0) {
      open.pop();
      interpolated();
    } else {
      if (open.length && c === '{') open[open.length - 1]++;
      if (open.length && c === '}') open[open.length - 1]--;
      push('symbol', endOf(SYMBOL, source, p));
    }
  }
  return found;
}

module.exports = { tokens };
