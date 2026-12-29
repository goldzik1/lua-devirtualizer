#!/usr/bin/env node
'use strict';
// Command line: node deob.js <file|directory>... [options]; "node deob.js --help" and docs/command-line.md explain it.
const fs = require('fs');
const path = require('path');
const { parseArguments, usage, UsageError } = require('./lib/cli/arguments');
const { planFiles } = require('./lib/cli/plan');
const { Console, summary, wentWell, readable } = require('./lib/cli/console');
const { compareBehaviour, warning } = require('./lib/cli/verify');
const { inParallel } = require('./lib/cli/schedule');
const { run } = require('./lib/cli/worker');
const { page } = require('./lib/page');
const { decode } = require('./lib/vm/source');
const { internalError } = require('./lib/bugs');
const { WARNING } = require('./lib/sandbox');

const stateOf = report => (report.incomplete ? 'incomplete' : report.virtualised ? 'ok' : 'plain');

/** The report is text, but what was found still consists of the bytes of the script. */
const readableFinding = f => ({ ...f, name: readable(f.name), text: readable(f.text), ...(f.from && { from: readable(f.from) }) });
const forReport = entry => (entry.findings ? { ...entry, findings: entry.findings.map(readableFinding) } : entry);

/** Puts a comment in front of a result; what was found in it moves down. */
function withHead(head, source, entry) {
  const lines = head.split('\n').length - 1;
  entry.lines += lines;
  if (entry.findings) entry.findings = entry.findings.map(f => ({ ...f, line: f.line + lines }));
  return head + source;
}

/** The page is an extra: a bug in it, or a file that cannot be written, costs only the page. */
function writePage(file, source, entry) {
  try {
    fs.writeFileSync(file, page({ name: path.basename(entry.input), source, entry }));
    entry.page = file;
  } catch (error) {
    entry.problem = `${entry.problem ? `${entry.problem}; ` : ''}the page could not be made: ${error.syscall ? error.message : internalError(error)}`;
    if (!error.syscall) entry.stack = entry.stack || error.stack;
  }
}

/** Processes one script and returns its entry of the report. */
async function process1(job, args, progress) {
  const started = Date.now();
  const script = { input: job.input, options: args.options, sandbox: args.sandbox };
  const { source: recovered, report = {}, error } = await run(script, args.timeout, progress);
  const entry = { input: job.input, output: null, state: 'failed', error: null, ...(args.html && { page: null }), ...report };
  let source = recovered;
  if (error) {
    entry.error = error.message;
    if (error.stack) entry.stack = error.stack;
  } else if (args.options.inspect) {
    entry.state = stateOf(report);
  } else {
    // Lua strings are bytes, and so is the text of a script
    const write = text => fs.writeFileSync(job.output, text, 'latin1');
    fs.mkdirSync(path.dirname(path.resolve(job.output)), { recursive: true });
    write(source);
    entry.output = job.output;
    entry.state = stateOf(report);
    if (args.verify && report.virtualised) {
      progress({ phase: 'verify' });
      entry.verify = await compareBehaviour(decode(fs.readFileSync(job.input)), source, report.profile, args.sandbox);
      if (entry.verify.kind === 'different') write(source = withHead(warning(entry.verify), source, entry));
    }
    if (args.html) writePage(job.page, source, entry);
  }
  entry.wallMs = Date.now() - started;
  return entry;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  if (args.help || args.version) {
    console.log(args.help ? usage() : require('./package.json').version);
    return 0;
  }
  const plan = planFiles(args.inputs, args.out, args.html, args.options.inspect), started = Date.now();
  if (!plan.length) throw new UsageError('no .lua, .luau or .txt files found');
  if (!args.sandbox) console.error(`deob: ${WARNING}`); // also with --quiet

  const width = Math.min(40, Math.max(...plan.map(job => job.name.length)));
  const screen = new Console({ total: plan.length, width, quiet: args.quiet, inspect: args.options.inspect });
  const entries = new Array(plan.length);
  await inParallel(plan.map(job => job.input), args.jobs, async nr => {
    const job = plan[nr];
    screen.start(job.input);
    entries[nr] = await process1(job, args, p => screen.progress(job.input, p));
    screen.finish(job.input, entries[nr], job.name);
  });
  screen.end(plan.length > 1 ? summary(entries, Date.now() - started, args.options.inspect) : '');

  if (args.report) {
    fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true });
    fs.writeFileSync(args.report, JSON.stringify(entries.map(forReport), null, 2) + '\n');
  }
  return entries.every(wentWell) ? 0 : 1;
}

// `| head` or somebody who leaves `less`: nobody reads the messages any more, so the work ends without a word, as other programs do it
process.stdout.on('error', error => {
  if (error.code !== 'EPIPE') throw error;
  process.exit(1);
});

main().then(
  code => { process.exitCode = code; },
  error => {
    // a wrong path or a full disk is no bug of this tool, everything else is
    if (!(error instanceof UsageError) && !error.syscall) throw error;
    console.error(`deob: ${error.message}${error instanceof UsageError ? '\nTry "node deob.js --help".' : ''}`);
    process.exitCode = 2;
  },
);
