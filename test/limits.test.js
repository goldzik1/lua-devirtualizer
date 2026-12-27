'use strict';
// What takes long, and what happens when the time is up: no script may keep the tool busy for longer than it is allowed to.
const vm = require('vm');
const RT = require('../lib/rt/runtime');
const { Suite } = require('./harness');

const suite = new Suite('limits');
const equal = (what, value, wanted) => { if (value !== wanted) throw new Error(`${what}: ${value} instead of ${wanted}`); };

/** How many functions the runtime translates to JavaScript while `work` runs. */
function translations(work) {
  const { Script } = vm;
  let count = 0;
  vm.Script = class extends Script { constructor(...args) { super(...args); count++; } };
  try { work(); } finally { vm.Script = Script; }
  return count;
}

// The interpreter of a loader is such a function, and the loader makes hundreds of closures of it.
suite.test('closures of a large function', () => {
  const source = `
    local list, sum = {}, 0
    for i = 1, 200 do
      local function count(n) if n > 0 then return count(n - 1) + i end ${'n = n + 1 '.repeat(7000)} return n end
      list[i] = count
    end
    for i, count in ipairs(list) do sum = sum + count(2) end
    return sum`;
  let sum;
  const count = translations(() => { [sum] = new RT.Runtime('roblox').load(source)(); });
  equal('result', sum, 200 * 7000 + 2 * (200 * 201) / 2);
  equal('translations', count, 2);
});

suite.finish();
