'use strict';
// Base of Roblox's value types (Vector2, CFrame, Color3, ...): immutable userdata with fields, methods and operators.
const E = require('../exec');
const { Unknown } = require('../unknown');
const { HostObject, LuaError, LuaTable, native, tname, libError, str2num } = E;

const f32 = Math.fround;
/** %.9g, how the engine prints the 32 bit floats of most types. */
const g9 = n => require('../../rt/numfmt').general(n, 9);
/** %g, used by the types that print through a C++ stream. */
const g6 = n => require('../../rt/numfmt').general(n, 6);

/**
 * Argument n of an engine function. `type` is the name typeof() gives; 'number' and 'string' convert like Luau does. Errors have the text
 * of the engine's bridge.
 */
function arg(args, n, type, otherwise) {
  const v = args[n - 1];
  if (v === undefined && otherwise !== undefined) return otherwise;
  if (type === 'number') {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && str2num(v) !== undefined) return str2num(v);
    if (v instanceof HostObject && v.asNumber) return v.asNumber();
  } else if (type === 'string') {
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return E.numstr(v);
    if (v instanceof HostObject && v.asString) return v.asString();
  } else if (type === 'table') {
    if (v instanceof LuaTable) return v;
    if (v instanceof HostObject && v.asTable) return v.asTable();
  } else if (tname(v) === type) {
    if (!(v instanceof Unknown)) return v;
    // something unknown says what the script wants to hear (hints.js) and has nothing of the type
    const { BY_TYPE } = require('./types');
    if (Object.hasOwn(BY_TYPE, type)) return BY_TYPE[type]();
  }
  const f = E.X.fr[E.X.ci];
  const to = f && f.lname ? ` to '${f.lname}'` : '';
  if (args.length < n) throw libError(`missing argument #${n}${to} (${type} expected)`);
  throw libError(`invalid argument #${n}${to} (${type} expected, got ${tname(v)})`);
}

class Value extends HostObject {
  /** Subclasses set: static tname, static fields { name: self => value }, static methods { name: (self, args) => results }. */
  get tname() { return this.constructor.tname; }

  index(k) {
    const type = this.constructor;
    const get = E.member(type.fields, k);
    if (get) return get(this);
    if (E.member(type.methods, k)) return boundMethod(type, k);
    if (typeof k !== 'string') throw libError(`invalid argument #2 (string expected, got ${tname(k)})`);
    throw new LuaError(`${k} is not a valid member of ${type.tname}`);
  }

  newindex(k) {
    const type = this.constructor;
    if (E.member(type.fields, k)) throw new LuaError(`${k} cannot be assigned to`);
    throw new LuaError(`${E.str(k)} is not a valid member of ${type.tname}`);
  }

  equals(o) {
    return this === o || (o instanceof Value && o.constructor === this.constructor && this.same(o));
  }

  same() { return false; }
}
Value.fields = {};
Value.methods = {};

/** The engine creates a fresh function every time a method of a value is read. */
function boundMethod(type, name) {
  const f = type.methods[name];
  return native(name, (...a) => f(arg(a, 1, type.tname), a));
}

module.exports = { Value, arg, f32, g6, g9 };
