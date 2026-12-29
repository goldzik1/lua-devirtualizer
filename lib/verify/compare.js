'use strict';
// Does a deobfuscated script behave like its original? Runs both in the same mock host and compares the traces.
//
//   const { compareSources } = require('./lib/verify/compare');
//   const { same, score, results } = await compareSources(original, output, { host: 'roblox', calls: 2, worlds: [0, 1] });
//
// `worlds`: variants of the guessed answers of the host (see trace.js). Every world is one comparison; the result is the worst of them.
// `processes`: 2 (default) runs both scripts at the same time, 1 one after the other.
// `readable`: text that shows what the script asks its host for (source.js), if `output` is not the best one for that.
const { parseSource } = require('../vm/source');
const { traceIsolated } = require('./trace');
const { diff } = require('./diff');
const { parallel } = require('./isolate');
const { KINDS } = require('./hosts');
const { readSource } = require('./source');
const { PROFILES } = require('../rt/profiles');

const DIALECT_OF_HOST = Object.fromEntries(Object.values(PROFILES).map(p => [p.name, p.dialect]));

/** The original as the loader reads it, for mistakes of the protector no host loads (vm/source.js). */
function readOriginal(text) {
  try {
    return parseSource(text).source;
  } catch { // the run will tell
    return text;
  }
}

/** What the runs of an original and its deobfuscated version need: { original: as the loader reads it, forOriginal, forOutput: options of trace() } */
function sidesOf(file, readable, options) {
  const { own, settings, hints, asksForFrames } = readSource(readable, DIALECT_OF_HOST[options.host]);
  // only for scripts that need it: from v14.9 on the protection looks at names and tracebacks itself, also while the program runs
  const common = { ...options, own, settings, hints, frameless: Boolean(asksForFrames) };
  return { original: readOriginal(file), forOriginal: { ...common, protected: true }, forOutput: { ...common, protected: 'inside', oneLine: true } };
}

async function compareSources(file, output, options = {}) {
  const { worlds = [0], reads, processes = 2, readable = output, ...rest } = options;
  const results = [], { original, forOriginal, forOutput } = sidesOf(file, readable, rest);
  for (const world of worlds) {
    const [a, b] = await parallel([() => traceIsolated(original, { ...forOriginal, world }), () => traceIsolated(output, { ...forOutput, world })], processes);
    results.push({ world, original: a, output: b, ...diff(a, b, { reads }) });
  }
  return { same: results.every(r => r.same), score: Math.min(...results.map(r => r.score)), results };
}

/** Mock host for a host profile of the loader (vm/load.js). */
const hostOf = profile => (KINDS.includes(profile) ? profile : 'roblox');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One line about the result of compareSources(): { kind: 'same' | 'different' | 'unknown', text } */
function verdict(result) {
  const failed = result.results.find(r => !r.ran);
  if (failed) return { kind: 'unknown', text: `not compared (${failed.notes.join('; ')})` };
  const actions = result.results.reduce((n, r) => n + r.matched, 0);
  const runs = result.results.length > 1 ? ` in ${result.results.length} runs` : '';
  const cut = result.results.some(r => r.original.stopped || r.output.stopped) ? ', as far as both ran' : '';
  if (result.same) {
    if (actions > 0) return { kind: 'same', text: `same (${plural(actions, 'action')}${runs}${cut})` };
    // an original whose program was seen to start and to end without doing anything is an empty script
    const empty = result.results.every(r => r.original.prologue && r.original.status === 'finished' && r.output.status === 'finished' && !cut);
    return empty ? { kind: 'same', text: 'same (the script does nothing)' } : { kind: 'unknown', text: `nothing to compare: neither of them does anything${cut}` };
  }
  const worst = result.results.find(r => !r.same);
  const { type, where, original, output } = worst.differences[0];
  const at = where ? `in ${where}: ` : '';
  const what = type === 'missing' ? `missing ${original}` : type === 'extra' ? `additional ${output}` : `${original} became ${output}`;
  const count = worst.missing + worst.extra + worst.changed;
  return { kind: 'different', text: `${plural(count, 'difference')} in ${plural(worst.matched + count, 'action')}, first: ${at}${what}` };
}

module.exports = { compareSources, sidesOf, verdict, hostOf };
