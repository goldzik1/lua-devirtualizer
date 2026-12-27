'use strict';
// Runs a job in a process of its own.
//
//   const result = await isolated('./lib/verify/trace', 'trace', [source, options], { seconds: 50 });
//
// Protected scripts need four things the caller's process cannot offer:
//   - A stack of some hundred MB: their anti-tamper code recurses to the engine's limit of 20000 calls. Only a Worker can have such a stack.
//   - V8 without Maglev: that compiler keeps recompiling the interpreter functions of these scripts, which are far too big for it. Without
//     it they run three times as fast.
//   - An end: a run that takes too long is killed from outside. The step budget of the host is what normally ends a run; the time limit is
//     only a safety net and makes the result `{ failed }`.
//   - Few rights: the process cannot read the files of the user, write or start programs (sandbox.js). So the job has to be a module of lib, and
//     what it needs from a file has to be among its arguments. The option `sandbox: false` gives it all rights.
//
// Arguments and results have to be plain data. A result { failed: text } means that the job itself broke, not the script.
const { isMainThread, parentPort, workerData } = require('worker_threads');
const path = require('path');
const { start, startThread, lock } = require('../sandbox');

const LIMITS = { seconds: 55, memory: 3072, stack: 512 };
const CHILD = 'verify-isolated-job'; // marks the process started below

function isolated(file, name, args = [], options = {}) {
  const { sandbox = true, ...limits } = { ...LIMITS, ...options };
  return new Promise(resolve => {
    const child = start('verify/isolate.js', [CHILD], {
      sandbox, execArgv: ['--no-maglev'], serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
    });
    let result;
    const done = r => {
      if (result) return;
      result = r;
      clearTimeout(timer);
      child.kill();
      resolve(r.failed ? { failed: r.failed } : r.value);
    };
    const timer = setTimeout(() => done({ failed: `no result after ${limits.seconds} s` }), limits.seconds * 1000);
    child.on('message', done);
    child.on('error', e => done({ failed: e.message }));
    // with code 1 it did not even start: Node.js has written the reason to the console
    child.on('exit', code => done({ failed: `the process ended with code ${code}${sandbox && code === 1 ? ', see --no-sandbox' : ''}` }));
    // the process has rights for the real path of lib, and here it can be that of a link
    const relative = path.relative(__dirname, path.resolve(file));
    child.send({ file: relative, name, args, limits, sandbox }, () => {}); // 'exit' says why it failed
  });
}

/** Runs `jobs` (functions returning promises) with at most `width` at a time. Results are in the order of the jobs. */
async function parallel(jobs, width = 4) {
  const results = [];
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, lane));
  return results;
}

/** Process between the caller and the worker: a Worker is the only thread whose stack size can be chosen. */
function startWorker() {
  process.once('message', job => {
    const { limits: { memory, stack }, sandbox } = job;
    const reply = r => process.send(r, () => process.exit(0));
    const fail = e => reply({ failed: e.expected ? e.message : String(e.stack || e).split('\n').slice(0, 6).join('\n') });
    try {
      if (sandbox !== false) lock();
    } catch (e) {
      fail(e);
      return;
    }
    const worker = startThread('verify/isolate.js', { sandbox, workerData: job, resourceLimits: { stackSizeMb: stack, maxOldGenerationSizeMb: memory } });
    worker.once('message', reply);
    worker.once('error', fail);
  });
  process.once('disconnect', () => process.exit(1)); // the caller is gone
}

module.exports = { isolated, parallel }; // before the job starts: its module may need this one

if (!isMainThread && workerData && workerData.limits) {
  const { file, name, args, sandbox } = workerData, job = require(path.resolve(__dirname, file))[name];
  if (sandbox !== false) lock();
  parentPort.postMessage({ value: job(...args) });
} else if (process.argv[2] === CHILD && process.send) {
  startWorker();
}
