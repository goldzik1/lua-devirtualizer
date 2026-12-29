'use strict';
/**
 * The clock of all time limits: CPU time of the running thread in ms, so that a busy machine does not turn into missing results. The wall clock
 * where Node has no such counter.
 */
const cpuNow = process.threadCpuUsage
  ? () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; }
  : () => Date.now();

/**
 * The moment (Date.now()) by which the work of this thread has to be done, because somebody waits for what there is of the result then. Nothing is
 * stopped from outside: whatever can take long asks isLate(). lib/pipeline.js says how much of the time each phase may use.
 */
let end = Infinity;

const timeLeft = () => end - Date.now();
const isLate = () => end !== Infinity && Date.now() >= end;

/** Runs `work`, which has to be done by `moment`, or earlier if it is part of other such work. */
function until(moment, work) {
  const outer = end;
  end = Math.min(outer, moment);
  try {
    return work();
  } finally {
    end = outer;
  }
}

/** Runs `work`, which has to leave this share of the time that is left, but not more than `ms`, to what comes behind it. */
function leaving(share, ms, work) {
  const left = timeLeft();
  return left === Infinity ? work() : until(Date.now() + left - Math.min(left * share, ms), work);
}

/** The clock for budgets: CPU time as long as nobody waits. */
const now = () => (end === Infinity ? cpuNow() : Date.now());

/** What the user is told about something that is missing or incomplete because of a time limit. */
const whyLate = () => (end === Infinity ? 'time limit' : 'the time was up, see --timeout');
class TimeLimit extends Error {
  constructor(message = whyLate()) { super(message); }
}

module.exports = { cpuNow, now, until, leaving, isLate, timeLeft, whyLate, TimeLimit };
