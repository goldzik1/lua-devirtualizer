'use strict';
// The processes that run code of protected scripts, with as few rights as Node.js can give them.
//
//   start('cli/worker.js', args, options)   a module of this directory as a process, options as for fork()
//   startThread('cli/worker.js', options)   in that process: a module as the thread that runs the script, options as for new Worker()
//   lock()                                  in both, when their modules are loaded and before the script is touched
//
// What keeps a script away from files, programs and the network are the Lua runtimes of this project (rt, verify). This is a second line behind
// them, for a script that finds a hole there and gets to run JavaScript. With the permission model of Node.js the process can read this directory
// and nothing else, and it cannot write or start programs. It gets few of the environment variables of the user, because they can hold passwords.
// It is no wall. Node.js does not promise that its permissions stop hostile code, and what lock() closes on top of them is not closed to somebody
// who knows Node.js from the inside.
const { fork, spawnSync } = require('child_process');
const dgram = require('dgram');
const dns = require('dns');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const path = require('path');
const v8 = require('v8');
const { Worker, isMainThread } = require('worker_threads');

const HOME = fs.realpathSync(__dirname); // permissions are about real paths, but the tool can be reached over a link
const REFUSED = 'Node.js could not restrict the rights of its process, so it was not run (see --no-sandbox)';
const WARNING = '--no-sandbox: only the Lua runtime of this tool keeps a script away from your files and the network';

// What the process sees of the environment: where Node.js finds its own libraries, and what the modules here ask for (rt/value.js).
// On Windows Node.js always adds some, such as PATH, TEMP and USERNAME.
const VARIABLES = ['LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'LUA_JS_STACK'];

const knows = flag => process.allowedNodeEnvironmentFlags.has(flag);

/** Flags for a process or a thread */
const rights = () => [
  knows('--permission') ? '--permission' : '--experimental-permission',
  `--allow-fs-read=${path.join(HOME, '*')}`,
  ...(knows('--no-experimental-sqlite') ? ['--no-experimental-sqlite'] : []), // some versions let it write its files anywhere
  '--no-warnings', // the user would read on his console that permissions are experimental
];

/** `sandbox: false` starts the process with all rights of the user. */
function start(file, args, { sandbox = true, execArgv = [], ...options } = {}) {
  if (!sandbox) return fork(path.join(HOME, file), args, { ...options, execArgv });
  return fork(path.join(HOME, file), args, {
    ...options,
    execArgv: [...rights(), '--allow-worker', ...execArgv],
    cwd: HOME, // in some versions a thread can read everything below the current directory of its process
    env: Object.fromEntries(VARIABLES.filter(name => name in process.env).map(name => [name, process.env[name]])),
  });
}

/** A thread that gets flags has the rights they say, and all rights if they say nothing about permissions. So this one may not start others. */
function startThread(file, { sandbox = true, ...options } = {}) {
  return new Worker(path.join(HOME, file), sandbox ? { ...options, execArgv: rights() } : options);
}

function isDenied(work) {
  try {
    work();
  } catch (error) {
    return Boolean(error) && error.code === 'ERR_ACCESS_DENIED';
  }
  return false;
}

function denied() {
  throw Object.assign(new Error('scripts have no access to this'), { code: 'ERR_ACCESS_DENIED' });
}

function takeAway(object, names = Object.keys(object)) {
  for (const name of names) if (typeof object[name] === 'function') object[name] = denied;
}

/**
 * Makes sure that the rights are restricted, or throws an error, and closes what the permissions leave open.
 * The permissions are tried out, because process.permission.has() gives wrong answers in several versions. Where they are missing these attempts
 * fail as well and leave nothing behind: the directory exists already, and it is no program.
 */
function lock() {
  const attempts = [() => fs.readdirSync(path.dirname(HOME)), () => fs.mkdirSync(HOME), () => { throw spawnSync(HOME).error; }];
  if (!isMainThread) attempts.push(() => new Worker('', { eval: true }));
  if (!attempts.every(isDenied)) throw Object.assign(new Error(REFUSED), { expected: true });

  // Node.js denies the network from v25 on. In older versions the documented ways to it go through these: http, https, http2, tls, fetch and
  // WebSocket connect with net.
  takeAway(net.Socket.prototype, ['connect']);
  takeAway(net.Server.prototype, ['listen', '_listen2']);
  takeAway(net, ['_createServerHandle', 'BoundSocket']);
  for (const module of [dgram, dns, dns.promises]) takeAway(module);
  takeAway(Module, ['register']); // starts a thread in which nothing of this was done, in some versions without the right to start one
  // The first versions of 20 and 22 give a WebAssembly program any files. The module is not loaded above, because that prints a warning.
  if (!knows('--allow-wasi')) takeAway(require('wasi'), ['WASI']);
  takeAway(v8, ['setFlagsFromString', 'setHeapSnapshotNearHeapLimit']); // both can make V8 write files
  delete process.report; // its settings name a file that Node.js overwrites when the memory is full, whatever the permissions say
  takeAway(process, ['kill', '_kill']); // signals to other processes
}

module.exports = { start, startThread, lock, REFUSED, WARNING };
