'use strict';
// --inspect: what is found in a script, what is not, and that no source is written.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { generate } = require('./vmgen');
const { Suite } = require('./harness');
const { findingsOf } = require('../lib/inspect');
const { Console, findingLines } = require('../lib/cli/console');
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
    ['names of JavaScript objects', 'constructor()\n__proto__.toString()\nlocal t = _G.constructor', ''],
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

function testLines() {
  const lines = findingLines({ findings: [{ what: 'code', name: 'load', line: 7, text: 'load(\x1b[2J"x")' }, { what: 'address', name: 'https://a.example', line: 12, text: 'print("https://a.example")' }] });
  suite.check('one line per place, and no text of the script controls the terminal',
    lines.join('\n') === '  loads code         line 7      load( [2J"x")\n  address            line 12     https://a.example', JSON.stringify(lines));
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
    fs.writeFileSync(path.join(dir, 'icon.lua'), `-- passwords are encrypted with SHA256 here\nlocal icon = "${'QUJD'.repeat(500)}"\n`);
    fs.writeFileSync(path.join(dir, 'other.lua'), '--[[ This file was protected with MoonSec V3 ]]\nprint("hi")\n');
    const run = spawnSync(process.execPath, [path.join(__dirname, '../deob.js'), '.', '--inspect', '--report', 'report.json'], { encoding: 'utf8', cwd: dir });
    const entries = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).map(entry => [entry.input, entry]));
    for (const name of ['protected.lua', 'open.lua']) {
      const { findings, output } = entries[name], what = findings.map(f => f.what).join();
      suite.check(name, what === 'code,web,address' && output === null, JSON.stringify(entries[name], null, 1));
    }
    suite.check('a script without protection is no failure', entries['open.lua'].state === 'plain' && entries['open.lua'].unprotected === true && !entries['protected.lua'].unprotected);
    suite.check('a comment about a cipher names no protector', entries['icon.lua'].state === 'plain', JSON.stringify(entries['icon.lua'], null, 1));
    suite.check('a script of another protector is one', run.status === 1 && entries['other.lua'].state === 'failed' && !entries['other.lua'].findings, run.stdout);
    suite.check('no source is written', fs.readdirSync(dir).sort().join() === 'icon.lua,open.lua,other.lua,protected.lua,report.json', fs.readdirSync(dir).join());
    suite.check('the places are printed', /^ {2}loads code +line \d+ +.*load\(body\)/m.test(run.stdout) && run.stdout.includes('3 of 4 scripts inspected completely, 1 failed'), run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

testFindings();
testLines();
testProgram();
suite.finish();
