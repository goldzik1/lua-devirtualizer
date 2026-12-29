'use strict';
/*
 * What tells the loader of a protected program from other code: it brings an interpreter, or starts one with loadstring, and the program as an
 * encoded text.
 */
const { isConst } = require('../dec/scope');
const { parse, lex, LuaSyntaxError } = require('../lang/parser');
const { MARK } = require('./origin');
const { dispatchLoops, hasHandlers } = require('./pe/analyse');
const { eachExpr, eachStat, subExprs } = require('./pe/syntax');
const { recordInterpreters } = require('./records/shape');

const isLong = s => s.length >= 1000 || (s.length >= 200 && !/\s/.test(s)); // longer than a word of any language

/** Does a string constant look like an encoded program, or like the mark at its beginning? */
const isData = s => isLong(s) || /^\x1b?LPH/.test(s);

/** Is it a whole program with the mark of Luraph? Loaders have the mark alone as well, v15 with a few characters more for its error messages. */
const isMarked = s => s.length >= 40 && MARK.test(s);

/** Is there such a program in a source? */
const holdsMarked = source => lex(source).some(({ k, v }) => k === 'str' && isMarked(v));

/** Is a text a protected script itself? */
const isProtectedSource = text => isLong(text) && isSource(text) && holdsMarked(text);

/** Is a text a script itself? */
function isSource(text) {
  try {
    return parse(text).main.body.length > 0;
  } catch (error) {
    if (!(error instanceof LuaSyntaxError)) throw error;
    return false;
  }
}

/** `while true do local v = list[i] i = i + 1` begins like the loop of an interpreter, but people write that, too. The handlers tell them apart. */
const isInterpreter = f => dispatchLoops(f).some(hasHandlers);

/** Functions that may run an encoded program. Beside the program every dispatch loop counts: the interpreter of a small one has few handlers. */
function machinesOf(ast) {
  const found = new Set(ast.funcs.filter(f => dispatchLoops(f).length > 0));
  for (const { node, runner } of recordInterpreters(ast)) found.add(node).add(runner);
  return found;
}

/** Does a function bring an encoded program and something that can run it? Then it holds a protected program of its own. */
function holdsProgram(node) {
  const funcs = [node];
  let data = false, loads = false;
  eachStat(node.body, s => {
    for (const part of subExprs(s)) eachExpr(part, e => {
      if (e.t === 'func') funcs.push(e);
      else if (e.t === 'str' && isData(e.v) && e.v.length > 'LPH:'.length) data = true;
      else if (e.t === 'global' && (e.v === 'loadstring' || e.v === 'load')) loads = true;
    });
  }, true);
  return data && (loads || machinesOf({ funcs }).size > 0);
}

/** local x = string.byte beside a loader, used by nobody: something that only other loaders of the same version need */
const isLeftover = s => s.t === 'local' && s.r.every(e => isConst(e) || e.t === 'global' || (e.t === 'index' && e.o.t === 'global' && isConst(e.k)));

module.exports = { isLong, isData, isMarked, holdsMarked, isSource, isProtectedSource, isInterpreter, machinesOf, holdsProgram, isLeftover };
