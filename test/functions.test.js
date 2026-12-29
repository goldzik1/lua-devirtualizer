'use strict';
// Comparison of a protected script with its deobfuscated version function by function (lib/verify/functions.js): also what no run ever reaches.
const { generate } = require('./vmgen');
const { deobfuscate } = require('../lib/pipeline');
const { compareFunctions, matchFunctions, report } = require('../lib/verify/functions');
const { parallel } = require('../lib/verify/isolate');
const { Suite } = require('./harness');

const HANDLERS = `
local total, enabled = 0, false
local function price(level, discount)
  return level * 25 - (discount or 5)
end
local shop = {}
function shop.toggle(name)
  enabled = not enabled
  if enabled then print("open", name) else print("closed", name) end
end
function shop.buy(player, level)
  local cost = price(level)
  total = total + cost
  player.coins = player.coins - cost
  return function(reason)
    print("refund", reason, cost * 3)
  end
end
function shop.report(list)
  for i, v in ipairs(list) do print(i, v, total) end
end
`;
const PROTECTED = {
  roblox: { style: 'v15', host: 'luau', seed: 5, source: `${HANDLERS}
local button = Instance.new("TextButton")
button.Activated:Connect(function() shop.buy(game.Players.LocalPlayer, 4) end)
local library = loadstring("local made = 0 return { make = function() made = made + 1 print('made', made) end }")()
_G.make = function() library.make() end
_G.shop = shop` },
  fivem: { style: 'v14', host: 'fivem', seed: 2, source: `${HANDLERS}
RegisterCommand("shop", function(source, args) shop.buy({ coins = 100 }, #args) end, false)
exports("shop", function() return shop end)` },
  luajit: { style: 'v14', host: 'luajit', seed: 4, source: `${HANDLERS}
client.set_event_callback("paint", function() shop.toggle("menu") end)
_G.shop = shop` },
};

/** Results of callFunctions() for functions that are given as lists of calls: a call is a list of texts, and { cut, events } when it ended early. */
function side(functions, old = []) {
  const texts = [], indexOf = text => (texts.includes(text) ? texts.indexOf(text) : texts.push(text) - 1);
  const behaviours = functions.map(calls => calls.map(call => ({ cut: call.cut || '', events: (call.events || call).map(indexOf) })));
  return { texts, behaviours, functions: functions.map((_, i) => ({ line: i + 1, params: 0, does: i })), old, cut: '' };
}

async function main() {
  const suite = new Suite('functions'), expect = (ok, text) => { if (!ok) throw new Error(text); };
  const cases = Object.entries(PROTECTED).map(([host, { source, ...options }]) => {
    const original = generate(source, options), output = deobfuscate(Buffer.from(original, 'latin1')).source;
    return { host, original, output, changed: output.replace(/ \* 3\b/, ' * 4') };
  });
  const run = (host, original, output) => () => compareFunctions(original, output, { host, seconds: 60 });
  const results = await parallel(cases.flatMap(({ host, original, output, changed }) => [run(host, original, output), run(host, original, changed)]), 2);

  cases.forEach(({ host, output, changed }, i) => {
    const [same, different] = results.slice(2 * i, 2 * i + 2);
    suite.test(`${host}: every function does what one of the original does`, () => {
      expect(same.ran && same.same && !same.cut, report(same));
      expect(same.matched === same.output.called && same.matched >= 6, `${same.matched} functions were compared\n${output}`);
    });
    suite.test(`${host}: a constant in a function that never runs`, () => {
      expect(changed !== output, `there is nothing to change in\n${output}`);
      const line = changed.slice(0, changed.indexOf(' * 4')).split('\n').length, [found, ...others] = different.differences || [];
      expect(different.ran && !different.same && found && !others.length, report(different));
      // the function begins in the line above
      expect(found.line === line - 1 && /refund/.test(found.nearest.original) && /refund/.test(found.nearest.output), `line ${line - 1}: ${report(different)}`);
    });
  });
  const [{ original, output }] = cases;
  const [broken, empty] = await parallel([run('roblox', original, `${output}\nend`), run('roblox', original, 'print(1)')], 2);
  suite.test('scripts that cannot be compared', () => {
    expect(!broken.ran && /^the output did not run/.test(broken.why), report(broken));
    expect(!empty.ran && /no function/.test(empty.why), report(empty));
  });

  // the handlers of both programs, and functions of the author around them
  const two = [4, 5].map(k => `pcall(function(...) ${generate(`${HANDLERS} _G.shop${k} = shop`.replace('* 3', `* ${k}`), { style: 'v15', host: 'luau', seed: k })} end)`);
  const file = `local function twice(x) return x * 2 end\n_G.twice = twice\n${two.join('\n')}`, text = deobfuscate(Buffer.from(file, 'latin1')).source;
  const [same, different] = await parallel([run('roblox', file, text), run('roblox', file, text.replace(' * 4', ' * 6'))], 2);
  suite.test('two programs in one file, and code of the author around them', () => {
    expect(!/LPH/.test(text) && text.includes(' * 4'), text);
    expect(same.ran && same.same && same.matched === same.output.called && same.matched >= 13, `${report(same)}\n${text}`);
    expect(different.ran && different.differences.length === 1 && /refund/.test(different.differences[0].nearest.original), report(different));
  });

  const [open, close, buy] = [[['open'], ['a']], [['close'], ['b']], [['buy'], ['c']]];
  const check = (label, a, b, wanted) => suite.test(label, () => {
    const r = matchFunctions(a, b), got = [r.matched, r.moved, r.different].join(' ');
    expect(got === wanted, `matched, moved, different: ${got} instead of ${wanted}`);
  });
  check('functions the output does not have are those of the protection', side([open, [['guard'], []], close, buy]), side([open, close, buy]), '3 0 0');
  check('another order', side([open, close, buy]), side([buy, open, close]), '3 1 0');
  check('one function for two', side([open, close]), side([open, open, close]), '2 0 1');
  check('calls that were cut off are compared as far as they go', side([[{ cut: 'step budget', events: ['a', 'b'] }]]), side([[['a', 'b', 'c']]]), '1 0 0');
  check('a call that ended is compared to its end', side([[['a', 'b']]]), side([[['a', 'b', 'c']]]), '0 0 1');
  suite.test('what the original did not get to in its time is no difference', () => {
    const r = matchFunctions({ ...side([open, close]), cut: 'time limit' }, side([open, [['x'], ['y']], close, buy]));
    expect(r.matched === 2 && r.late === 1 && r.different === 1 && r.differences[0].line === 2, JSON.stringify(r));
  });
  check('numbers of objects count when both sides made equally many', side([[['Frame#3.Name']]], [['Frame', 4]]), side([[['Frame#4.Name']]], [['Frame', 4]]), '0 0 1');
  check('and otherwise they do not', side([[['Frame#3.Name']]], [['Frame', 4]]), side([[['Frame#4.Name']]], [['Frame', 5]]), '1 0 0');
  suite.test('and of those that agree in none, the one whose events are most alike', () => {
    const { differences: [{ nearest }] } = matchFunctions(side([[['error: nil']], [['print: refund 135']], [['print: 1']]]), side([[['print: refund 180']]]));
    expect(nearest.calls === 0 && nearest.original === 'print: refund 135', JSON.stringify(nearest));
  });
  suite.test('the report shows the place where two long texts differ', () => {
    const counts = { created: 1, called: 1, cut: '' }, [x, y] = ['one', 'two'].map(end => `${'a'.repeat(300)}${end}`);
    const text = report({ ...matchFunctions(side([[[x]]]), side([[[y]]])), original: counts, output: counts });
    expect(/^  - \.\.\.a{40}one$/m.test(text) && /^  \+ \.\.\.a{40}two$/m.test(text), text);
  });
  suite.test('the nearest function is the one that agrees in most calls', () => {
    const { differences: [{ line, nearest }] } = matchFunctions(side([[['a'], ['b'], ['c']], [['a'], ['x'], ['y']]]), side([[['a'], ['b'], ['d']]]));
    expect(line === 1 && nearest.calls === 2 && nearest.call === 2 && nearest.original === 'c' && nearest.output === 'd', JSON.stringify(nearest));
  });
  suite.finish();
}
main();
