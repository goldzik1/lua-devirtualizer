'use strict';
// What an error text says without what depends on the compiler: positions, and names that only the interpreter under a VM or only our output has.

// `(internal)`, and nothing at all in v9.2, is what the protection reports for an instruction whose line it does not know
const POSITION = /(?:Luraph Script|LPH|Script|\[string \\?"[^"\n]*?\\?"\]):(?:\d+|\(internal\)|(?=:)):? ?/g;

function neutral(text) {
  return text.replace(POSITION, '')
    .replace(/attempt to call missing method '[^'\n]*' of [\w.]+/g, 'attempt to call a nil value')
    .replace(/attempt to concatenate [\w.]+ with [\w.]+/g, 'attempt to concatenate')
    .replace(/attempt to compare ([\w.]+) <=? ([\w.]+)/g, (_, a, b) => `attempt to compare ${[a, b].sort().join(' and ')}`);
}

module.exports = { neutral };
