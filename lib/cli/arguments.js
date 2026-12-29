'use strict';
// Command line -> { inputs, out, jobs, timeout, report, verify, html, sandbox, quiet, help, version, options }
const { defaultJobs } = require('./schedule');

const DIALECTS = ['auto', 'luau', 'lua51', 'lua52', 'lua53', 'lua54', 'luajit', 'cfx'];

/** Wrong usage; the message is one sentence for the user. */
class UsageError extends Error {}

const usage = () => `Shows what a Lua script does when its code runs on an embedded virtual machine, as Luraph makes them:
its source in readable form or, with --inspect, a list of what it reaches outside of itself.
Use it only on scripts that are yours or that you may analyse, see "Permitted use" in README.md.

Usage: node deob.js <file|directory>... [options]

  -o, --out <path>       where the result goes: a file for one script, otherwise a directory
                         (default: <name>.deob.lua beside the script)
  -j, --jobs <n>         scripts processed at the same time (default here: ${defaultJobs()}); it is fewer
                         while they need more memory than there is
  -t, --timeout <s>      time limit per script in seconds (default: 300)
      --dialect <name>   syntax of the output: ${DIALECTS.slice(0, 4).join(', ')},
                         ${DIALECTS.slice(4).join(', ')} (default: auto, the one of the script's host)
      --inspect          do not write the source, only list what the script reaches: web requests, files,
                         commands, code it loads, addresses; also for scripts without protection
      --html             also write a page beside the result that shows the source with colours, notes
                         where the script reaches outside, and a list of its functions
      --keep-protection  leave the code in the output that the protector has added
      --no-rename        keep v1, v2, ... instead of names guessed from the way values are used
      --verify           run the script and the result in a mock host and compare what they do;
                         takes up to two minutes per script
      --report <file>    write details about every script as JSON (see docs/command-line.md)
      --no-sandbox       give the processes that run code of a script all your rights, for systems
                         where Node.js cannot restrict them
  -q, --quiet            only print what went wrong
  -v, --version          version of this tool
  -h, --help             this text

Directories are searched for .lua, .luau and .txt files; the results keep their place in the tree.
Exit code: 0 everything was recovered completely, 1 something failed, has gaps, behaves
differently (--verify) or has no page (--html), 2 wrong usage.`;

function parseArguments(argv) {
  const args = {
    inputs: [], out: null, jobs: defaultJobs(), timeout: 300, report: null, verify: false, html: false, sandbox: true, quiet: false, help: false, version: false, options: {},
  };
  const words = [...argv];
  while (words.length) {
    let word = words.shift(), attached = null;
    if (word === '--') {
      args.inputs.push(...words);
      break;
    }
    const m = /^(--[a-z-]+)=(.*)$/s.exec(word);
    if (m) [, word, attached] = m;
    const value = () => {
      if (attached !== null) return attached;
      if (!words.length) throw new UsageError(`${word} needs a value`);
      return words.shift();
    };
    const number = () => {
      const text = value(), n = Number(text);
      if (!(n > 0)) throw new UsageError(`${word} needs a number greater than 0, not ${text}`);
      return n;
    };
    switch (word) {
      case '-o': case '--out': args.out = value(); break;
      case '-j': case '--jobs': args.jobs = Math.ceil(number()); break;
      case '-t': case '--timeout': args.timeout = number(); break;
      case '--dialect': {
        const name = value();
        if (!DIALECTS.includes(name)) throw new UsageError(`unknown dialect ${name} (known are ${DIALECTS.join(', ')})`);
        args.options.dialect = name;
        break;
      }
      case '--inspect': args.options.inspect = true; break;
      case '--html': args.html = args.options.findings = true; break;
      case '--keep-protection': args.options.keepProtection = true; break;
      case '--no-rename': args.options.rename = false; break;
      case '--verify': args.verify = true; break;
      case '--report': args.report = value(); break;
      case '--no-sandbox': args.sandbox = false; break;
      case '-q': case '--quiet': args.quiet = true; break;
      case '-v': case '--version': args.version = true; break;
      case '-h': case '--help': args.help = true; break;
      default:
        if (word.startsWith('-') && word !== '-') throw new UsageError(`unknown option ${word}`);
        args.inputs.push(word);
    }
  }
  if (!args.help && !args.version && !args.inputs.length) throw new UsageError('no input given');
  if (args.options.inspect && (args.out !== null || args.verify || args.html)) {
    throw new UsageError('--inspect writes no result, so it does not go together with --out, --verify and --html');
  }
  return args;
}

module.exports = { parseArguments, usage, UsageError };
