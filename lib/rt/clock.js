'use strict';
/**
 * The clock of all time limits: CPU time of the running thread in ms, so that a busy machine does not turn into missing results. The wall clock
 * where Node has no such counter.
 */
const cpuNow = process.threadCpuUsage
  ? () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; }
  : () => Date.now();

module.exports = { cpuNow };
