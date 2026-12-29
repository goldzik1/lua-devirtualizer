// Not strict on purpose, see where.js.
// Argument checks of the builtins, with the error texts of the host.
const { LuaTable, LuaBuffer, LuaFloat, toInt64, type } = require('../value');

function makeChecks(R) {
  const { fail, readNumber, numberText, tostr, style } = R;
  const { luau, version, floats } = style;
  const adjective = luau ? 'invalid' : 'bad';

  // argument number n of builtin `name`
  const argError = (n, name, msg) => fail(`${adjective} argument #${n} to '${name}' (${msg})`);

  // count = number of arguments passed, if known: tells a missing argument from nil
  function typeError(n, name, expected, v, count) {
    if (luau && n > count) return fail(`missing argument #${n} to '${name}' (${expected} expected)`);
    return argError(n, name, `${expected} expected, got ${n > count ? 'no value' : type(v)}`);
  }

  function str(v, n, name, count) {
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return numberText(v);
    if (type(v) === 'number') return tostr(v);
    throw typeError(n, name, 'string', v, count);
  }
  function num(v, n, name, count) {
    if (typeof v === 'number') return v;
    if (v instanceof LuaFloat) return v.v;
    if (typeof v === 'bigint') return Number(v);
    const x = typeof v === 'string' ? readNumber(v) : undefined;
    if (x === undefined) throw typeError(n, name, 'number', v, count);
    return x instanceof LuaFloat ? x.v : Number(x);
  }
  const isLong = v => typeof (typeof v === 'string' ? readNumber(v) : v) === 'bigint'; // an integer of more than 53 bits
  // whole number; hosts without integers cut the fraction off, and what does not fit becomes the lowest integer, see toInt64
  function int(v, n, name, count) {
    const x = num(v, n, name, count), fits = x >= -(2 ** 63) && x < 2 ** 63;
    if (floats && !(fits && Number.isInteger(x)) && !isLong(v)) throw argError(n, name, 'number has no integer representation');
    return fits || floats ? Math.trunc(x) + 0 : -(2 ** 63);
  }
  // the same with all 64 bits, as a bigint
  function int64(v, n, name, count) {
    if (floats && isLong(v)) return BigInt(v);
    return toInt64((floats ? int : num)(v, n, name, count));
  }
  function table(v, n, name, count) {
    if (v instanceof LuaTable) return v;
    throw typeError(n, name, 'table', v, count);
  }
  function func(v, n, name, count) {
    if (typeof v === 'function') return v;
    throw typeError(n, name, 'function', v, count);
  }
  function buffer(v, n, name, count) {
    if (v instanceof LuaBuffer) return v;
    throw typeError(n, name, 'buffer', v, count);
  }
  function any(v, n, name, count) {
    if (v === undefined && n > count) throw luau ? fail(`missing argument #${n}`) : argError(n, name, 'value expected');
    return v;
  }
  return {
    argError, typeError, str, num, int, int64, table, func, buffer, any,
    optInt: (v, d, n, name) => (v === undefined ? d : int(v, n, name)),
    optNum: (v, d, n, name) => (v === undefined ? d : num(v, n, name)),
    optStr: (v, d, n, name) => (v === undefined ? d : str(v, n, name)),
  };
}

module.exports = { makeChecks };
