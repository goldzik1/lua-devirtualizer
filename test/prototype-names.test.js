'use strict';
// Names that every object of JavaScript has (constructor, __proto__, toString, ...) in scripts that go through the whole tool: a table of the tool
// that is an ordinary object finds something under them although nobody has put it there.
//
// Every program is protected and recovered twice, with these names and with others of the same shape that nobody knows. Both results have to do what
// the program does, and with the same names they have to be the same text: then nothing took one of the names for something else than a name.
//
// One more name is on no object, but whoever looks for it in an ordinary object is reported. That finds the lookups that go well by luck.
const { parse, KEYWORDS } = require('../lib/lang/parser');
const { renameLocals } = require('../lib/dec/names');
const { trace } = require('../lib/verify/trace');
const { diff, report } = require('../lib/verify/diff');
const engine = require('../lib/vm/engine');
const facts = require('../lib/vm/pe/facts');
const objects = require('../lib/vm/pe/objects');
const { Translator } = require('../lib/vm/pe/hostvalues');
const { Dyn } = require('../lib/vm/pe/values');
const { STYLES, HOSTS } = require('./vmgen');
const { recover } = require('./vmgen/recover');
const { Suite } = require('./harness');

const suite = new Suite('prototype names');

// ---- names ----

const SPY = 'lookedUp';
const NAMES = Object.getOwnPropertyNames(Object.prototype);

/** Parts of the names -> what stands there in the names nobody knows. No other word of a result contains one of them. */
const PARTS = [['constructor', 'konstructor'], ['pro', 'qro'], ['string', 'ztring'], ['getter', 'ketter'], ['setter', 'zetter'], ['of', 'qf']];
const capital = s => s[0].toUpperCase() + s.slice(1);
const BOTH_CASES = PARTS.flatMap(([from, to]) => [[from, to], [capital(from), capital(to)]]);
const exchange = (text, pairs) => pairs.reduce((s, [from, to]) => s.split(from).join(to), text);
const TWINS = new Map(NAMES.map(name => [name, exchange(name, BOTH_CASES)]));
const withTwins = source => source.replace(/\w+/g, word => TWINS.get(word) || word);
const withNames = result => exchange(result, BOTH_CASES.map(([from, to]) => [to, from]));

const lookups = new Map(); // place in lib -> what was going on
let now = '';
const spy = () => {
  const [, file, line] = /[\\/]lib[\\/](.*?):(\d+):\d+\)?$/m.exec(new Error().stack) || [];
  if (file && !lookups.has(`${file}:${line}`)) lookups.set(`${file}:${line}`, now);
};
Object.defineProperty(Object.prototype, SPY, { configurable: true, get: spy, set: spy });

// ---- programs ----

/** The names as globals, fields, methods, texts, parameters, local variables, keys and entries of metatables: for every host. */
const EVERYWHERE = `
print(constructor, __proto__, toString, valueOf, hasOwnProperty, isPrototypeOf, propertyIsEnumerable, toLocaleString, lookedUp)
print(__defineGetter__, __defineSetter__, __lookupGetter__, __lookupSetter__)
print((pcall(function() return isPrototypeOf(1) end)), (pcall(function() return hasOwnProperty("x", 2) end)), (pcall(function() return lookedUp.x end)))
constructor = 1
__proto__ = "two"
function toString(v) return "text " .. tostring(v) end
function lookedUp(v, w) return v, w end
valueOf = { hasOwnProperty = 3, __proto__ = 4, constructor = "field" }
print(constructor + 1, __proto__, toString(5), lookedUp(6), valueOf.hasOwnProperty, valueOf.isPrototypeOf, valueOf.__proto__, valueOf.constructor)
constructor, __proto__ = __proto__, constructor
print(constructor, __proto__)
constructor = nil
print(constructor)
local t = { constructor = "c", __proto__ = "p", ["toString"] = "s", lookedUp = 5, [1] = "valueOf" }
print(t.constructor, t.__proto__, t.toString, t.lookedUp, t.valueOf, t.hasOwnProperty, #t)
t.valueOf = function(self, x) return self.lookedUp + x end
t.hasOwnProperty = "changed"
t.__proto__ = nil
print(t:valueOf(3), t.hasOwnProperty, t.__proto__, rawget(t, "constructor"), rawget(t, "isPrototypeOf"))
local object = {}
function object:toString() return "object " .. self.constructor end
function object.constructor(a, b) return a, b end
function object:hasOwnProperty(k) return self[k] ~= nil end
print(object.constructor(1, 2), object:hasOwnProperty("toString"), object:hasOwnProperty("valueOf"), object:hasOwnProperty("__proto__"))
object.constructor = "made"
print(object:toString())
local names = { ${[...NAMES, SPY].map(name => `"${name}"`).join(', ')} }
local count = {}
for i, key in ipairs(names) do count[key] = (count[key] or 0) + i end
for _, key in ipairs(names) do count[key] = count[key] * 2 end
for _, key in ipairs(names) do print(key, count[key], t[key] ~= nil) end
local function params(constructor, __proto__, toString, valueOf, hasOwnProperty, ...)
  local isPrototypeOf, propertyIsEnumerable = ..., constructor
  return hasOwnProperty, valueOf, toString, __proto__, constructor, isPrototypeOf, propertyIsEnumerable
end
print(params(1, 2, 3, 4, 5, 6))
local meta = setmetatable({}, {
  __index = function(_, k) return "index " .. k end, __newindex = function(s, k, v) rawset(s, k, "set " .. tostring(v)) end,
  constructor = 1, __proto__ = 2, valueOf = 3,
})
meta.constructor = 1
print(meta.constructor, meta.__proto__, meta.valueOf, meta["toString"])
for k, v in pairs({ __proto__ = "only" }) do print(k, v, #k) end
print(("toString"):len(), #"__proto__", ("valueOf"):sub(1, 5), ("a.constructor.b"):gsub("constructor", "__proto__"))
print(type(string.constructor), type(math.toString), type(table.__proto__), type(("x").valueOf), type(coroutine.hasOwnProperty))
if t.hasOwnProperty == "constructor" then print("wrong") elseif t.constructor == "c" then print("right") end
print(select("#", constructor, toString), type(toString), type(valueOf), type(constructor))
local loaded = (loadstring or load)("local valueOf = ... return constructor, toString(valueOf)", "=constructor")
print(loaded("toLocaleString"))
print(pcall(error, "constructor"))
local co = coroutine.wrap(function(constructor) local toString = coroutine.yield(constructor) return toString end)
print(co("constructor"), co("__proto__"))
goodbye = { __proto__ = { __proto__ = { constructor = { "end" } } } }
print(goodbye.__proto__.__proto__.constructor[1])`;

/** What a script does with its host, the names in the place of classes, events, properties, commands, ... */
const WITH_HOST = {
  luau: `
local function works(f, ...) return (pcall(f, ...)) end
print(works(function() local o = Instance.new("constructor") o:Destroy() return o end))
print(works(function() local o = Instance.new("__proto__") o.toString = 1 return o.valueOf end))
print(works(function() local o = Instance.new("lookedUp") o:lookedUp() return o end))
print(works(function() return Vector3.FromAxis(Enum.Axis.constructor) end), works(function() return Vector3.FromNormalId(Enum.NormalId.toString).X end))
print(works(function() return Rect.new(Vector2.new(1, 2), "constructor").Min end), works(function() return Enum.toString.valueOf end))
print(works(function() return game:GetService("constructor") end), works(function() return BrickColor.new("constructor") end))
local part, child = Instance.new("Part"), Instance.new("Folder")
child.Name = "constructor"
child.Parent = part
print(part.constructor, part:FindFirstChild("constructor"), part:FindFirstChild("valueOf"), part:IsA("toString"), tostring(child), pcall(part.constructor, part, 1))
for _, object in ipairs(part:GetChildren()) do if object:IsA("constructor") then print(object) end end
for _, object in ipairs(part:GetChildren()) do if object:IsA("lookedUp") then print(object) end end
part:SetAttribute("__proto__", 5)
print(part:GetAttribute("__proto__"), part:GetAttribute("toString"))
part.ChildAdded:Connect(function(constructor) print(constructor) end)
print(works(function() return part.Changed.constructor end), works(function() return part.Changed:valueOf() end), works(function() return part.lookedUp end))
print(works(function() hookmetamethod(game, "constructor", function(self, key) return key end) end))
print(works(function() hookmetamethod(game, "lookedUp", function(self, key) return key end) end))
local function reveal(list) for _, item in ipairs(list) do item.toString = true end end
local function hide(list) for _, item in ipairs(list) do item.lookedUp = false end end
local items, all = { { constructor = 1, lookedUp = 2 }, { constructor = 3, lookedUp = 4 } }, {}
reveal(items) hide(items)
for i, item in ipairs(items) do all[i] = item.lookedUp print(all[i]) end
local others, byIndex = {}, {}
for i, item in ipairs(items) do table.insert(others, item.constructor) byIndex[i] = item.constructor end
local amount = tonumber("5")
print(#others, #byIndex, items[1].toString, pcall(part.constructor, part, amount), (pcall(items[1].lookedUp, items[1], amount)))`,
  fivem: `
RegisterNetEvent("constructor")
AddEventHandler("constructor", function(toString, valueOf) print(source, toString, valueOf) end)
RegisterNetEvent("__proto__", function(data) print(data.constructor, data.__proto__) data.toString = 1 end)
RegisterNetEvent("lookedUp", function(data, other) print(data.lookedUp, other) end)
TriggerEvent("toString", "valueOf", { constructor = 1 })
TriggerServerEvent("hasOwnProperty", "constructor")
RegisterCommand("valueOf", function(source, args, raw) print(args.constructor, raw) end, false)
local value, other = GetConvar("constructor", "none"), GetConvar("lookedUp", "none")
local pool, list = GetGamePool("constructor"), GetGamePool("lookedUp")
print(value, other, pool, list, GetHashKey("toString"), GetConvarInt("__proto__", 1))
for _, vehicle in ipairs(GetGamePool("toString")) do print(vehicle) end
exports("toString", function(x) return x end)
print(exports.constructor:valueOf("__proto__"))
local ESX = exports["es_extended"]:getSharedObject()
local player = ESX.GetPlayerFromId(source)
print(player.constructor, player.toString(1))
MySQL.Async.fetchAll("SELECT * FROM constructor WHERE __proto__ = @toString", { ["@toString"] = value }, function(rows) print(rows[1].valueOf) end)
RegisterNUICallback("constructor", function(data, cb) cb(data.__proto__) end)
SendNUIMessage({ constructor = "toString", __proto__ = 1 })
SetBlipSprite(AddBlipForCoord(1.0, 2.0, 3.0), "constructor")
Citizen.InvokeNative(GetHashKey("valueOf"), "toString")`,
  luajit: `
local reference, other = ui.reference("constructor", "toString", "valueOf")
local checkbox, box = ui.new_checkbox("LUA", "constructor", "__proto__"), ui.new_checkbox("LUA", "B", "lookedUp")
local slider = ui.new_slider("LUA", "B", "toString", 0, 100, 50)
client.set_event_callback("constructor", function(event) print(event.constructor, event.__proto__) end)
client.set_event_callback("lookedUp", function(event) print(event.lookedUp) end)
client.set_event_callback("paint", function() renderer.text(1, 2, 255, 255, 255, 255, "", 0, "toString") end)
print(entity.get_prop(entity.get_local_player(), "constructor"), cvar.constructor:get_int(), cvar.toString, cvar.lookedUp)
local ffi = require("ffi")
ffi.cdef("typedef struct { int constructor; } __proto__;")
print(ui.get(checkbox), ui.get(box), ui.get(slider), ui.get(reference), other, database.read("constructor"))
database.write("__proto__", { toString = 1 })
local native = vtable_bind("engine.dll", "constructor", 5, "void*(__thiscall*)(void*)")
print(native(), panorama.open().constructor.toString("valueOf"))`,
  lua51: `
print((pcall(require, "constructor")), package.loaded.constructor, package.loaded.toString, package.loaded.lookedUp)
print(os.getenv("constructor"), io.open("__proto__/constructor"), string.format("%s %q", "constructor", "__proto__"))
print(getmetatable("").constructor, getmetatable("").__index.valueOf, select(2, pcall(error, { toString = 1 })).toString)`,
};
WITH_HOST.lua54 = WITH_HOST.lua51;

/** What a script does in its mock host has to be the same. */
function sameTrace(source, result, host) {
  const [a, b] = [source, result].map(text => trace(text, { host: host === 'luau' ? 'roblox' : host })), r = diff(a, b);
  return r.same && r.matched > 3 ? [] : [`in the mock host: ${report(r)}`];
}

function firstOtherLine(a, b) {
  const x = a.split('\n'), y = b.split('\n'), at = x.findIndex((line, i) => line !== y[i]);
  return `line ${at + 1} is ${JSON.stringify(x[at])}, but ${JSON.stringify(y[at])} for names nobody knows`;
}

function check(label, source, options, hasHost) {
  now = label;
  const [named, plain] = [source, withTwins(source)].map(text => {
    const { problems, result } = recover({ source: text, seed: 1, ...options });
    return { result, problems: problems.length || !hasHost ? problems : sameTrace(text, result, options.host) };
  });
  suite.check(`${label}, names nobody knows`, !plain.problems.length, plain.problems.join('; '));
  const isSame = !named.problems.length && named.result === withNames(plain.result);
  suite.check(label, isSame, named.problems.join('; ') || firstOtherLine(named.result, withNames(plain.result)));
}

for (const style of Object.keys(STYLES)) {
  for (const host of Object.keys(HOSTS)) {
    check(`${style} ${host}`, EVERYWHERE, { style, host }, false);
    check(`${style} ${host} and its functions`, WITH_HOST[host], { style, host }, true);
  }
}

// What the evaluator remembers about an object of the engine beside its fields is nothing a script can ask for.
suite.test('fields that nobody has set', () => {
  const { problems, result } = recover({ style: 'v14', host: 'luau', seed: 1, source: `
local rng, path = Random.new(5), Instance.new("Path2D")
print(rng:NextInteger(1, 1000))
print(rng["#state"])
path:SetControlPoints({ Path2DControlPoint.new(UDim2.fromScale(0, 0)), Path2DControlPoint.new(UDim2.fromScale(1, 1)) })
print(path["#points"])` });
  if (problems.length || !result.includes('print(rng["#state"])') || !/print\(\w+\["#points"\]\)/.test(result)) throw new Error(`${problems.join('; ')}\n${result}`);
});

// ---- tables that no program of the generator reaches ----

for (const name of [...NAMES, SPY]) {
  now = `the evaluator, ${name}`;
  suite.test(now, () => {
    const f = new Dyn({ t: 'global', v: name }), foreign = { what: 'an object of the host' };
    const wrong = [
      engine.hasMethod(name, name) && 'method of a class',
      engine.fromEnum('Vector3.FromAxis', name) && 'axis',
      objects.callFunction({}, f, ['text'], null) && 'call of a function',
      facts.result(name, () => [], [facts.constant(1)]) && 'result of a function',
      new Translator({}, () => name).own(foreign) !== foreign && 'type of a constant',
    ].filter(Boolean);
    if (wrong.length) throw new Error(`known as ${wrong.join(', ')}`);
  });
}

// ---- functions the choice of names knows ----

const TABLES = ['bot', 'csgo', 'fivem', 'roblox', 'stdlib'].flatMap(file => Object.values(require(`../lib/dec/naming/${file}`)));
const isTable = t => typeof t === 'object' && t !== null && Object.getPrototypeOf(t) === Object.prototype;
const isPath = name => name.split('.').every(word => /^[A-Za-z_]\w*$/.test(word) && !KEYWORDS.includes(word));
const KNOWN = [...new Set(TABLES.filter(isTable).flatMap(t => Object.keys(t)))].filter(isPath);
const CALLS = [
  [KNOWN, name => `local a, b = ${name}("${SPY}", "${SPY}") print(a, b) ${name}("${SPY}", function(a, b) print(a, b) end)`],
  [KNOWN.filter(name => !name.includes('.')),
    name => `local a, b = x:${name}("${SPY}", "${SPY}") print(a, b) x.${name}:Connect(function(a) print(a.${SPY}) end)`],
];
for (const target of ['roblox', 'fivem']) {
  now = `names of variables, ${target}`;
  suite.test(now, () => {
    for (const [names, call] of CALLS) {
      for (let i = 0; i < names.length; i += 200) {
        renameLocals(parse(names.slice(i, i + 200).map(name => `do ${call(name)} end`).join('\n')), { target });
      }
    }
  });
}

suite.check('names of a script are not looked up in ordinary objects', lookups.size === 0, [...lookups].map(([place, what]) => `\n    lib/${place}: ${what}`).join(''));
suite.finish(40);
