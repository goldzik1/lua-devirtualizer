'use strict';
// One script in a process and a thread of its own. The thread has a stack deep enough for heavily nested code. The process is there because V8 ends
// the whole process when a heap is full or the machine has no memory left: that must not take the other scripts with it. And it has fewer rights than
// the user, because the loader of the script runs in it (sandbox.js).
//
//   run({ input, options }, seconds, onProgress) -> Promise of { source, report } or { error: { message, stack? }, report }
//   with options.inspect there is no source, but report.findings (../inspect); with options.findings there are both
//
// input is the path of the script. It is read here: the process that works on it gets the contents and needs no files of the user.
// onProgress({ phase, functions }) is called a few times per second while the work goes on.
const fs = require('fs');
const { isMainThread, parentPort, workerData } = require('worker_threads');
const { internalError } = require('../bugs');
const { start, startThread, lock, REFUSED } = require('../sandbox');

const STACK_MB = 256;
const HEAP_MB = 8192;
// The pipeline has to be done before the time limit. What it is about to do then has to come to its end, and of the text nothing can be left out: that
// takes a part of the time, for small scripts as well.
const inTime = ms => ms - Math.max(ms * 0.05, Math.min(ms * 0.2, 1000));
const CHILD = 'one-script';

/** @param job sandbox: false gives the process all rights of the user; heapMb: most memory for the objects of one script */
function run({ input, options, sandbox = true }, seconds, onProgress = () => {}, heapMb = HEAP_MB) {
  let script;
  try {
    script = fs.readFileSync(input);
  } catch (error) {
    return Promise.resolve({ error: { message: `it could not be read: ${error.message}` }, report: { version: null } });
  }
  return new Promise(resolve => {
    const child = start('cli/worker.js', [CHILD], { sandbox, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let last = {}, complaint = '', kept = null; // kept: a result that only waits for its findings
    const finish = result => {
      clearTimeout(timer);
      child.removeAllListeners();
      child.on('error', () => {}); // what happens while it stops does not matter any more
      child.kill();
      resolve(result);
    };
    const fail = (message, stack) => finish(kept ? withoutFindings(kept, { message, stack }) : { error: { message, stack } });
    const busy = () => (last.phase ? `, it was busy with this: ${last.phase}` : '');
    const timer = setTimeout(() => fail(`no result within ${seconds} s${busy()} (see --timeout)`), seconds * 1000);
    child.stderr.on('data', data => { complaint = (complaint + data).slice(-4000); });
    child.stderr.on('error', () => {}); // of a process that could not be started, 'error' of the child says why
    child.on('message', message => {
      if (message.progress) onProgress(last = message.progress);
      else if (message.kept) ({ kept } = message);
      else if (kept && message.error) fail(message.error.message, message.error.stack);
      else finish(message);
    });
    child.on('error', error => {
      // the program that is running here exists: what Windows did not find is the current directory, which can have 258 characters at most
      if (sandbox && error.code === 'ENOENT') fail(REFUSED);
      else fail(`internal error: ${error.message}`, error.stack);
    });
    child.on('close', (code, signal) => {
      if (/ERR_ACCESS_DENIED|bad option/.test(complaint)) fail(REFUSED, complaint); // it could not read its own modules, or knows no permissions
      else if (/out of memory|Allocation failed/.test(complaint)) fail(`there was not enough memory for it${busy()}; the limit for one script is ${heapMb / 1024} GB`);
      else fail(`its process ended with ${signal || `code ${code}`}${busy()}`, complaint || undefined);
    });
    child.send({ script, options: { ...options, until: Date.now() + inTime(seconds * 1000) }, heapMb, sandbox }, () => {}); // 'close' says why it failed
  });
}

/** Inside of the process: starts the thread and passes on what it says. */
function serve() {
  process.once('message', ({ script, options, heapMb, sandbox }) => {
    try {
      if (sandbox !== false) lock();
    } catch (error) {
      process.send({ error: explain(error) });
      return;
    }
    const limits = { stackSizeMb: STACK_MB, maxOldGenerationSizeMb: heapMb };
    const worker = startThread('cli/worker.js', { sandbox, workerData: { script, options, sandbox }, resourceLimits: limits });
    worker.on('message', message => process.send(message));
    worker.on('error', error => {
      const message = error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? `it needs more than ${heapMb / 1024} GB of memory` : `internal error: ${error.message}`;
      process.send({ error: { message, stack: error.stack } });
    });
    worker.on('exit', code => process.send({ error: { message: `the worker thread ended with code ${code}` } })); // counts only without a result
  });
  process.on('disconnect', () => process.exit()); // nobody waits for the result any more
}

/** Errors that are meant for the user pass as they are; everything else is a bug of this tool and says where. */
function explain(error) {
  return error.expected ? { message: error.message } : { message: internalError(error), stack: error.stack };
}

/** The search for findings is an extra: when it fails, the result stays and says so. */
function withoutFindings({ source, report }, { message, stack }) {
  const problem = `${report.problem ? `${report.problem}; ` : ''}the places where the script reaches outside could not be listed: ${message}`;
  return { source, report: { ...report, problem, ...(stack && !report.stack && { stack }) } };
}

function work({ script, options, sandbox }) {
  // lib/inspect by its full name: a lib/inspect.js left over from version 0.1.0 would be taken first
  const work = options.inspect ? require('../inspect/index').inspectScript : require('../pipeline').deobfuscate;
  let next = 0;
  const onProgress = progress => {
    const now = Date.now();
    if (now < next && !progress.begins) return;
    next = now + 150;
    parentPort.postMessage({ progress });
  };
  try {
    if (sandbox !== false) lock();
    const result = work(script, { ...options, onProgress });
    if (options.findings) {
      parentPort.postMessage({ kept: result });
      onProgress({ phase: 'inspect', begins: true });
      result.report.findings = require('../inspect/index').findingsOf(result.source, result.report.dialect || 'any');
    }
    parentPort.postMessage(result);
  } catch (error) {
    parentPort.postMessage({ error: explain(error), report: error.report });
  }
}

if (!isMainThread && workerData && workerData.script) work(workerData);
else if (require.main === module && process.argv[2] === CHILD && process.send) serve();

module.exports = { run, withoutFindings };
