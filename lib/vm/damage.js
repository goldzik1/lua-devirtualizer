'use strict';
/*
 * Scripts that were damaged on their way to the user: no host can load them any more, but nothing of the program is missing.
 *
 *   repair(source, error, isEmpty) -> { source, what }, null when nothing of that kind is wrong with it
 *     error   the LuaSyntaxError of the source, null when it has none; isEmpty: there is no statement in it
 *     what    what was wrong, for the user: half a sentence
 */
const { parse, lex, position, LuaSyntaxError } = require('../lang/parser');
const { isMarked } = require('./origin');

const HEADER = /^\s*-- This file was (?:generated|protected) using Luraph Obfuscator v?[\d.]*\d(?: \[[^\]\s]*\]| by memcorrupt\.)?/;

/** The tool 25ms puts a function of its own around an operation of the interpreter to see its operands. The host it ran in had that function. */
function withoutHook(source) {
  if (!source.includes('_25ms')) return null;
  const tokens = lex(source);
  let script = '', from = 0;
  tokens.forEach(({ k, v, p }, i) => {
    if (k !== 'id' || v !== '_25ms' || tokens[i + 1].k !== '(') return;
    script += source.slice(from, p);
    from = tokens[i + 1].p;
  });
  return from ? { source: script + source.slice(from), what: 'its interpreter calls _25ms(), a function of another tool that no host has' } : null;
}

/** `\z` skips the white space behind it. No-break spaces, which web pages make of some spaces, are none for Lua: they stay in the text. */
function withoutNoBreakSpaces(source) {
  const script = source.replace(/\\z(?:\s*\xc2?\xa0)+\s*/g, '\\z ');
  return script === source ? null : { source: script, what: 'some of the spaces in the texts of its loader had become no-break spaces' };
}

// `t[1] = wait(0.1); (function(...) ... end)("LPH...")`: the loader goes on without the unpacked program
const PAUSE = /=\s*(?:task\.)?wait\([\d.]*\);(?=\(function\([^]{0,1500}?["'[]LPH[^\w\s])/;

function withoutPause(source) {
  const script = source.replace(PAUSE, '=');
  return script === source ? null : { source: script, what: 'somebody has put a wait() in front of the program that its loader unpacks' };
}

/** The header is a comment up to the end of its line. Without the line breaks behind it the whole script is. */
function behindHeader(source) {
  const [header] = HEADER.exec(source) || [], script = header && source.slice(header.length).trim();
  return script ? { source: `${header}\n\n${script}`, what: 'the line breaks behind its header were gone, so all of it was a comment' } : null;
}

/** Answers of a web API that were saved as they are. */
function insideJson(source) {
  if (!/^\s*["{[]/.test(source)) return null;
  const found = [];
  const look = value => {
    if (typeof value === 'string' && HEADER.test(value)) found.push(value);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(look);
  };
  try {
    look(JSON.parse(Buffer.from(source, 'latin1').toString('utf8')));
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  return found.length === 1 ? { source: Buffer.from(found[0], 'utf8').toString('latin1'), what: 'the script stood inside of a JSON text' } : null;
}

/** The loader ends with `return (function(...) ... end)(...)`, and nothing can follow a return. */
function beforeEnd(source, { pos }) {
  const script = source.slice(0, pos);
  try {
    const ast = parse(script), last = ast.main.body[ast.main.body.length - 1];
    if (!last || last.t !== 'return' || !isMarked(ast)) return null;
  } catch (e) {
    if (e instanceof LuaSyntaxError) return null;
    throw e;
  }
  const rest = source.slice(pos).trim(), quote = JSON.stringify(rest.length > 40 ? `${rest.slice(0, 40)}...` : rest);
  return { source: script, what: `behind the end of the script, in line ${position(source, pos).line}, stood something that no host can load: ${quote}` };
}

function repair(source, error, isEmpty) {
  if (!error) return withoutHook(source) || withoutNoBreakSpaces(source) || withoutPause(source) || (isEmpty ? behindHeader(source) : null);
  return insideJson(source) || (error.eof ? null : beforeEnd(source, error));
}

module.exports = { repair };
