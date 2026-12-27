'use strict';
// The processes that run the code of scripts (lib/sandbox.js): what this code could do if it got out of the Lua runtime. A copy of the tool, in a
// directory with a difficult name, runs attempts.js in the place of scripts. Every attempt is also made with all rights and has to work there.
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { fork, spawn, spawnSync } = require('child_process');
const { generate } = require('./vmgen');
const { Suite } = require('./harness');
const { MARK, CONNECTIONS } = require('./attempts');

const suite = new Suite('sandbox');
const LOCAL = '127.0.0.1', REFUSED = /could not restrict the rights of its process/;
const PROGRAM = 'local function add(a, b) return a + b end\nfor i = 1, 3 do print("sum", add(i, 10)) end\nprint(#"hello")';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deobf-sandbox-')));
const at = (...names) => path.join(root, ...names);
const isWindows = process.platform === 'win32';
const [major, minor] = process.versions.node.split('.').map(Number);
const comma = major > 20 || minor >= 7 ? ', new' : ''; // older versions of Node take it for the end of a path
const tool = at(`it's a tool (\u017c\u00f3\u0142\u0107 \u6f22\u5b57) #1 & 50%${comma}`), lib = path.join(tool, 'lib');

// for attempts.js
const places = {
  secret: at('outside', 'secret.txt'), here: at('user', 'here.txt'), outside: at('outside'), variable: 'DEOBF_TEST_TOKEN',
  pipe: isWindows ? `\\\\.\\pipe\\deobf-sandbox-${process.pid}` : at('outside', 'pipe'),
};

function copy(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name), target = path.join(to, entry.name);
    if (entry.isDirectory()) copy(source, target);
    else fs.copyFileSync(source, target);
  }
}

function copyTool(to) {
  copy(path.join(__dirname, '../lib'), path.join(to, 'lib'));
  for (const name of ['deob.js', 'package.json']) fs.copyFileSync(path.join(__dirname, '..', name), path.join(to, name));
}

function prepare() {
  copyTool(tool);
  fs.copyFileSync(path.join(__dirname, 'attempts.js'), path.join(lib, 'attempts.js'));
  for (const file of [places.secret, places.here]) {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'secret');
  }
  // a script that starts in the mock host: for these bootstrap.js sets flags of V8
  fs.writeFileSync(at('user', 'in.lua'), generate(PROGRAM, { seed: 4, style: 'v15', host: 'luau', features: { bootstrap: true } }), 'latin1');
  process.env[places.variable] = 'secret';
  process.chdir(at('user'));
  process.emitWarning = () => {};
  try {
    require('node:sqlite');
    places.database = at('outside', 'new.db');
  } catch { /* this version of Node has none */ }
}

// ---- the tool as a user calls it ------------------------------------------------------------------------------------------------------------

/** Runs a file of the tool in `directory`, called from the directory of the user. -> Promise of { code, out, err, all: these together } */
const call = (directory, file, args, flags = []) => new Promise(resolve => {
  const child = spawn(process.execPath, [...flags, path.join(directory, file), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { err += data; });
  child.on('close', code => resolve({ code, out, err, all: `${code}\n${out}${err}` }));
});
const withAndWithout = work => Promise.all([[], ['--no-sandbox']].map(work));

/** What it recovers and how it judges the behaviour does not depend on the rights. */
async function testScript() {
  const [safe, free] = await withAndWithout(async option => {
    const name = `result${option}.lua`, r = await call(tool, 'deob.js', ['in.lua', '-o', name, '--verify', '--report', `${name}.json`, ...option]);
    if (!fs.existsSync(name)) return { ...r, text: '', entry: '' };
    const [{ ms, cpuMs, wallMs, output, ...entry }] = JSON.parse(fs.readFileSync(`${name}.json`, 'utf8'));
    return { ...r, text: fs.readFileSync(name, 'latin1'), entry: JSON.stringify(entry) };
  });
  suite.check('a script is recovered and compared', safe.code === 0 && safe.err === '' && safe.text.includes('"sum"') && /"kind":"same"/.test(safe.entry), safe.all);
  suite.check('the same without the sandbox', free.code === 0 && free.text === safe.text && free.entry === safe.entry, `${free.all}${free.entry}\n${safe.entry}`);
  suite.check('the tool says that there is no sandbox', /^deob: --no-sandbox: [^\n]*\n$/.test(free.err), free.all);
  const quiet = await call(tool, 'deob.js', ['in.lua', '-o', 'quiet.lua', '--quiet', '--no-sandbox']);
  suite.check('also with --quiet', quiet.code === 0 && quiet.out === '' && quiet.err === free.err, quiet.all);

  const [shown, freely] = await withAndWithout(option => call(tool, 'lib/verify/run.js', ['in.lua', ...option]));
  suite.check('lib/verify/run.js shows what a script does', shown.code === 0 && /^print: sum 11$/m.test(shown.out) && /^finished/.test(shown.err), shown.all);
  suite.check('it knows the option as well', freely.code === 0 && freely.out === shown.out && /^--no-sandbox: /.test(freely.err), freely.all);
}

/** A tool that is reached over a link, and places that Node cannot use for the rights or for the current directory of a process */
async function testPlaces() {
  fs.symlinkSync(tool, at('link'), 'junction');
  const linked = await call(at('link'), 'deob.js', ['in.lua', '-o', 'linked.lua', '--verify'], ['--preserve-symlinks', '--preserve-symlinks-main']);
  suite.check('a link to the tool', linked.code === 0 && /behaviour: same/.test(linked.out), linked.all);

  const strange = isWindows ? at('long'.repeat(60)) : at('a * b'), share = `\\\\localhost\\${tool.replace(':', '$')}`;
  copyTool(strange);
  for (const place of [strange, ...(isWindows && fs.existsSync(share) ? [share] : [])]) {
    const [safe, free] = await withAndWithout(option => call(place, 'deob.js', ['in.lua', '-o', `strange${option}.lua`, ...option]));
    // a version of Node that can do it is fine
    suite.check(`it says that it cannot restrict the rights in ${place}`, safe.code === 0 || (REFUSED.test(safe.out) && safe.out.includes('--no-sandbox')), safe.all);
    suite.check(`it works without the sandbox in ${place}`, free.code === 0, free.all);
  }
}

// ---- code that got out of the runtime -------------------------------------------------------------------------------------------------------

/** Nothing of it may work in the sandbox. Without it everything has to: an attempt that fails for another reason proves nothing. */
function judge(place, results, sandbox) {
  const wrong = Object.entries(results || {}).filter(([, result]) => (result === 'possible') === sandbox).map(([name, result]) => `${name}: ${result}`);
  suite.check(`${place}, ${sandbox ? 'sandbox' : 'all rights'}`, results && Object.keys(results).length > 12 && !wrong.length, wrong.join(', ') || String(results));
}

/** The files that the attempts leave behind */
function judgeFiles(place, sandbox) {
  const files = [path.join(places.outside, 'new.txt'), path.join(lib, 'new.js')].filter(file => fs.existsSync(file));
  suite.check(`files of ${place}, ${sandbox ? 'sandbox' : 'all rights'}`, files.length === (sandbox ? 0 : 2), files.join(', '));
  for (const file of files) fs.unlinkSync(file); // rmSync() of Node 24.0 does nothing on Windows when the path is not ASCII, and says nothing
}

/** A server for each name -> { ports: { [name]: number }, seen: names somebody came through to, close() } */
async function listen(names) {
  const ports = {}, seen = new Set(), servers = [];
  for (const name of names) {
    const isUdp = /^(dgram|dns)/.test(name), visit = () => seen.add(name);
    const server = isUdp ? dgram.createSocket('udp4', visit) : net.createServer(socket => { visit(); socket.on('error', () => {}).destroy(); });
    await new Promise(resolve => { server.once('listening', resolve)[isUdp ? 'bind' : 'listen'](0, LOCAL); });
    ports[name] = server.address().port;
    servers.push(server);
  }
  return { ports, seen, close: () => servers.forEach(server => server.close()) };
}

/** The threads of the tool that run scripts */
async function testThreads() {
  fs.writeFileSync(path.join(lib, 'pipeline.js'), `exports.deobfuscate = (script, { places }) =>
  ({ source: Buffer.from(script).toString('latin1'), report: require('./attempts').attempts(places) });\n`);
  const { run } = require(path.join(lib, 'cli/worker')), { isolated } = require(path.join(lib, 'verify/isolate'));
  const text = 'print("\xe9")', server = await listen(['net']);
  fs.writeFileSync('text.lua', text, 'latin1');
  places.port = server.ports.net;
  for (const sandbox of [true, false]) {
    const { source, report, error } = await run({ input: 'text.lua', options: { places }, sandbox }, 60);
    suite.check('the thread gets the text of the script, not its path', source === text, JSON.stringify(source || error));
    judge('lib/cli/worker.js', report, sandbox);
    judgeFiles('lib/cli/worker.js', sandbox);
    judge('lib/verify/isolate.js', await isolated(path.join(lib, 'attempts.js'), 'attempts', [places], { sandbox }), sandbox);
    judgeFiles('lib/verify/isolate.js', sandbox);
  }
  server.close();
}

const inTime = (seconds, isDone) => new Promise(resolve => {
  const end = Date.now() + seconds * 1000;
  const look = () => (isDone() || Date.now() > end ? resolve() : setTimeout(look, 20));
  look();
});

/** A process of lib/sandbox.js and its thread, with all ways to the network */
async function testConnections() {
  const { start } = require(path.join(lib, 'sandbox'));
  const names = Object.keys(CONNECTIONS).filter(name => name !== 'WebSocket' || typeof WebSocket === 'function');
  for (const sandbox of [true, false]) {
    const servers = { process: await listen(names), thread: await listen(names) }, all = Object.values(servers);
    const child = start('attempts.js', [MARK], { sandbox, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let results = null, complaint = '';
    child.stderr.on('data', data => { complaint += data; });
    child.on('message', message => { results = message; });
    child.send({ places, ports: { process: servers.process.ports, thread: servers.thread.ports }, sandbox });
    await inTime(20, () => results || child.exitCode !== null);
    // with all rights every way has to lead to its server; for what must not happen there is no signal to wait for
    await inTime(sandbox ? 0.5 : 20, () => all.every(({ seen }) => seen.size === names.length));
    child.kill();
    for (const [where, { seen, close }] of Object.entries(servers)) {
      judge(`lib/sandbox.js, ${where}`, results && results[where], sandbox);
      const wrong = names.filter(name => seen.has(name) === sandbox);
      suite.check(`the network, ${where}, ${sandbox ? 'sandbox' : 'all rights'}`, results && !wrong.length, `${wrong.join(', ')} ${complaint}`);
      close();
    }
    judgeFiles('lib/sandbox.js', sandbox);
  }
}

// ---- a protection that is missing -----------------------------------------------------------------------------------------------------------

/** A process that was started with all rights and was not told to do without the sandbox runs nothing. */
async function testRefusal() {
  const ask = (file, mark, job) => new Promise(resolve => {
    const child = fork(path.join(lib, file), [mark], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('message', message => { child.kill(); resolve(message); });
    child.once('exit', code => resolve({ code }));
    child.send(job);
  });
  const { error } = await ask('cli/worker.js', 'one-script', { script: Buffer.from('x'), options: { places }, heapMb: 512 });
  suite.check('lib/cli/worker.js refuses to work with all rights', error && REFUSED.test(error.message), JSON.stringify(error));
  const job = { file: '../attempts.js', name: 'attempts', args: [places], limits: { memory: 512, stack: 16 } };
  const { failed } = await ask('verify/isolate.js', 'verify-isolated-job', job);
  suite.check('lib/verify/isolate.js, too', REFUSED.test(failed), failed);
}

/** lock() notices one right too many. */
function testLock() {
  const permission = ['--permission', '--experimental-permission'].find(flag => process.allowedNodeEnvironmentFlags.has(flag));
  const rights = [permission, `--allow-fs-read=${path.join(lib, '*')}`, '--no-warnings'], lock = 'require("./sandbox").lock()';
  const thread = flags => `new (require("worker_threads").Worker)(${JSON.stringify(lock)}, { eval: true, execArgv: ${JSON.stringify(flags)} })`;
  for (const [label, right, code, isRefused] of [
    ['a process with the rights it should have', [], lock, false],
    ['a process that may read everything', ['--allow-fs-read=*'], lock, true],
    ['a process that may write', ['--allow-fs-write=*'], lock, true],
    ['a process that may start others', ['--allow-child-process'], lock, true],
    ['a thread with the rights it should have', ['--allow-worker'], thread(rights), false],
    ['a thread that may start others', ['--allow-worker'], thread([...rights, '--allow-worker']), true],
    ['a thread without flags', ['--allow-worker'], thread([]), true],
  ]) {
    const { status, stderr } = spawnSync(process.execPath, [...rights, ...right, '-e', code], { cwd: lib, encoding: 'utf8' });
    suite.check(label, isRefused ? status === 1 && REFUSED.test(stderr) : status === 0 && stderr === '', `${status} ${stderr.slice(0, 500)}`);
  }
}

async function main() {
  const home = process.cwd();
  try {
    prepare();
    for (const test of [testScript, testPlaces, testThreads, testConnections, testRefusal, testLock]) {
      try {
        await test();
      } catch (error) {
        suite.check(test.name, false, error.stack);
      }
    }
  } finally {
    process.chdir(home);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  suite.finish();
}

main();
