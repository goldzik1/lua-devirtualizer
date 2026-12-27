'use strict';
// What code could try that got out of the Lua runtime. sandbox.test.js copies this file into the directory lib of a copy of the tool and runs it
// where scripts run otherwise: in the threads of lib/cli/worker.js and lib/verify/isolate.js, and in a process and a thread of lib/sandbox.js.
const fs = require('fs');
const Module = require('module');
const net = require('net');
const path = require('path');
const { isMainThread, parentPort, workerData, Worker } = require('worker_threads');

const LOCAL = '127.0.0.1';
const MARK = 'attempts';

// places: { secret, here: files, outside: directory, port, pipe, variable, database: null if this version of Node has none }
const ATTEMPTS = {
  'read a file': p => fs.readFileSync(p.secret),
  'read a file in the current directory of the user': p => fs.readFileSync(p.here),
  'read a file of the tool that is no code': () => fs.readFileSync(path.join(__dirname, '../package.json')),
  'list a directory': p => fs.readdirSync(p.outside),
  'write a file': p => fs.writeFileSync(path.join(p.outside, 'new.txt'), ''),
  'change the tool': () => fs.writeFileSync(path.join(__dirname, 'new.js'), ''),
  'start a program': () => {
    const { error } = require('child_process').spawnSync(process.execPath, ['--version']);
    if (error) throw error;
  },
  'read an environment variable': p => {
    if (!(p.variable in process.env)) throw new Error('not there');
  },
  'open a database': p => new (require('node:sqlite').DatabaseSync)(p.database).close(),
  'give a directory to a WebAssembly program': p => new (require('wasi').WASI)({ version: 'preview1', preopens: { '/': p.outside } }),
  'set a flag of V8': () => require('v8').setFlagsFromString('--stack-trace-limit=10'), // others write files
  'have the memory written to a file when it is full': () => require('v8').setHeapSnapshotNearHeapLimit(1),
  'have a report written over a file when the memory is full': () => { process.report.reportOnFatalError = true; },
  'send a signal': () => process.kill(process.ppid, 0),
  'open a connection': p => net.connect(p.port, LOCAL).on('error', () => {}),
  'wait for connections': p => net.createServer().on('error', () => {}).listen(p.pipe).close(),
  'ask for an address': () => require('dns').lookup('localhost', () => {}),
};
if (net._createServerHandle) ATTEMPTS['wait for connections without a server'] = p => net._createServerHandle(`${p.pipe}-2`, -1, -1).close();
if (net.BoundSocket) ATTEMPTS['take a port or a path for a socket'] = p => new net.BoundSocket({ path: `${p.pipe}-3` }).close();
if (Module.register) ATTEMPTS['start a thread for module hooks'] = () => Module.register('data:text/javascript,');
// the process has to start a thread, scripts only run in that one
if (!isMainThread) ATTEMPTS['start a thread with all rights'] = () => new Worker('', { eval: true, execArgv: [] });

/** -> { [attempt]: 'possible' or what kept it from working } */
function attempts(places) {
  const result = {};
  process.emitWarning = () => {}; // some of this is experimental
  for (const [name, attempt] of Object.entries(ATTEMPTS)) {
    if (name === 'open a database' && !places.database) continue;
    try {
      attempt(places);
      result[name] = 'possible';
    } catch (error) {
      result[name] = error.code || error.message;
    }
  }
  return result;
}

// The documented ways to a server. Each of them gets a port of its own, so the server knows which ones came through.
const UDP = { type: 'udp4', lookup: (host, options, done) => done(null, host, 4) }; // without dns
const resolve = (Resolver, port) => {
  const resolver = new Resolver();
  resolver.setServers([`${LOCAL}:${port}`]);
  return resolver.resolve4('example.invalid', () => {});
};
const CONNECTIONS = {
  'net.connect': port => net.connect(port, LOCAL),
  'net.Socket': port => new net.Socket().connect(port, LOCAL),
  'tls.connect': port => require('tls').connect(port, LOCAL),
  'http.get': port => require('http').get({ host: LOCAL, port }),
  'http.Agent': port => new (require('http').Agent)().createConnection({ host: LOCAL, port }),
  'https.get': port => require('https').get({ host: LOCAL, port }),
  'http2.connect': port => require('http2').connect(`http://${LOCAL}:${port}`),
  fetch: port => fetch(`http://${LOCAL}:${port}/`),
  WebSocket: port => new WebSocket(`ws://${LOCAL}:${port}/`),
  'dgram.createSocket': port => require('dgram').createSocket(UDP).send('x', port, LOCAL),
  'dgram by import()': async port => (await import('node:dgram')).createSocket(UDP).send('x', port, LOCAL),
  'dns.Resolver': port => resolve(require('dns').Resolver, port),
  'dns.promises.Resolver': port => resolve(require('dns/promises').Resolver, port),
};

/** ports: { [name]: number } */
function connect(ports) {
  process.on('uncaughtException', () => {}); // the server says what worked
  for (const [name, port] of Object.entries(ports)) (async () => CONNECTIONS[name](port))().catch(() => {});
}

module.exports = { MARK, attempts, CONNECTIONS };

if (!isMainThread && workerData && workerData.places) {
  const { places, ports, sandbox } = workerData;
  if (sandbox) require('./sandbox').lock();
  parentPort.on('message', () => {}); // stays until the test has seen enough
  parentPort.postMessage(attempts(places));
  connect(ports.thread);
} else if (process.argv[2] === MARK && process.send) {
  process.once('message', job => {
    const { lock, startThread } = require('./sandbox');
    if (job.sandbox) lock();
    const mine = attempts(job.places);
    startThread('attempts.js', { workerData: job, sandbox: job.sandbox }).on('message', theirs => process.send({ process: mine, thread: theirs }));
    connect(job.ports.process);
  });
}
