'use strict';
// Which files are read and where the results go: planFiles(inputs, out, withPages, isInspection) -> [{ input, name, output, page }]
const fs = require('fs');
const path = require('path');
const { UsageError } = require('./arguments');

const SCRIPT = /\.(?:lua|luau|txt)$/i;
const RESULT = /\.deob\.lua$/i; // our own output of an earlier run

const isDirectory = file => fs.existsSync(file) && fs.statSync(file).isDirectory();
const isFile = file => fs.existsSync(file) && fs.statSync(file).isFile();
// One name per file, also where a.lua and A.LUA are the same one
const identity = file => (process.platform === 'linux' ? path.resolve(file) : path.resolve(file).toLowerCase());

/** The same behind links and for short names of Windows (LONGNA~1). A file that is not there yet is in a directory that is. */
function placeOf(file) {
  let there = path.resolve(file), rest = '';
  while (!fs.existsSync(there) && path.dirname(there) !== there) [there, rest] = [path.dirname(there), path.join(path.basename(there), rest)];
  try {
    there = fs.realpathSync.native(there);
  } catch { /* a disk that does not tell it */ }
  return identity(path.join(there, rest));
}

/** cmd.exe and PowerShell hand "*.lua" over as it is. withResults: also what this tool has written */
function expand(input, withResults) {
  const name = path.basename(input), directory = path.dirname(input);
  if (!/[*?]/.test(name) || fs.existsSync(input)) return [input];
  const pattern = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  const found = isDirectory(directory) ? fs.readdirSync(directory).filter(f => pattern.test(f) && (withResults || !RESULT.test(f))).sort() : [];
  if (!found.length) throw new UsageError(`no file matches ${input}`);
  return found.map(f => (directory === '.' && !input.startsWith('.') ? f : path.join(directory, f)));
}

/** "._shop.lua" is no script: macOS keeps there what it knows about shop.lua, on volumes and in archives that have no other place for it. */
function isAppleDouble(file) {
  try {
    return path.basename(file).startsWith('._') && fs.readFileSync(file).readUInt32BE(0) === 0x00051607;
  } catch {
    return false; // too short, or it cannot be read: then its line says so
  }
}

/**
 * Scripts below a directory, as paths relative to it. A directory that cannot be read is among them: it gets a line that says so.
 * everywhere: nothing is left out, neither directories that hold no work of the user as a rule, nor what links point to, nor our own results.
 */
function scriptsIn(directory, everywhere) {
  const found = [], links = [], seen = new Set();
  const isSkipped = name => !everywhere && (name === 'node_modules' || name.startsWith('.'));
  const search = below => {
    const here = path.join(directory, below);
    let entries;
    try {
      if (everywhere) { // links can go round in circles
        const place = fs.realpathSync(here);
        if (seen.has(place)) return;
        seen.add(place);
      }
      entries = fs.readdirSync(here, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch (error) {
      if (!below) throw error;
      found.push(below);
      return;
    }
    for (const entry of entries) {
      const name = path.join(below, entry.name), file = path.join(directory, name);
      if (entry.isDirectory()) {
        if (!isSkipped(entry.name)) search(name);
      } else if (entry.isSymbolicLink() && isDirectory(file)) links.push(name);
      else if (SCRIPT.test(name) && (everywhere || !RESULT.test(name)) && !isAppleDouble(file)) found.push(name);
    }
  };
  search('');
  if (everywhere) for (const link of links) search(link); // at the end: where a script has a path without a link, that one counts
  return found;
}

/**
 * What messages call a script: the path below the directory that was searched, or the name of the file. With several inputs that can say too little:
 * then the whole path. files: [{ input, relative, isBelow }], isBelow: found in a directory
 */
function namesOf(files, isOnlyInput) {
  const times = new Map();
  for (const { relative } of files) times.set(relative, (times.get(relative) || 0) + 1);
  return files.map(({ input, relative, isBelow }) => (times.get(relative) > 1 || (isBelow && !isOnlyInput) ? input : relative));
}

/** The page of a result has its name and another extension. */
const pageOf = output => `${output.slice(0, output.length - path.extname(output).length)}.html`;

/**
 * Directories are searched, and their tree is kept below `out`. No two results or pages share a file, and no script is overwritten.
 * withPages: every result gets a page beside it, otherwise `page` is null. isInspection: nothing is written, and nothing is left out of a directory.
 * name: what messages call the script, see namesOf().
 */
function planFiles(inputs, out, withPages = false, isInspection = false) {
  const files = [], given = inputs.flatMap(input => expand(input, isInspection)); // files: { input, relative: path below the output directory, isBelow }
  for (const input of given) {
    if (!fs.existsSync(input)) throw new UsageError(`no such file or directory: ${input}`);
    if (isDirectory(input)) files.push(...scriptsIn(input, isInspection).map(f => ({ input: path.join(input, f), relative: f, isBelow: true })));
    else files.push({ input, relative: path.basename(input), isBelow: false });
  }
  const known = new Set();
  const scripts = files.filter(({ input }) => !known.has(identity(input)) && known.add(identity(input)));
  const single = scripts.length === 1 && !inputs.some(isDirectory);
  const intoFile = out !== null && single && !isDirectory(out) && !/[\\/]$/.test(out);
  if (out !== null && !intoFile && isFile(out)) throw new UsageError(`${out} is a file, but the results of ${single ? 'a directory' : 'several scripts'} need a directory`);

  if (intoFile && withPages && identity(pageOf(out)) === identity(out)) {
    throw new UsageError(`--out names the file for the source, and the page beside it would have the same name: ${out}`);
  }

  const taken = new Set(), names = namesOf(scripts, given.length === 1), places = new Set(isInspection ? [] : scripts.map(({ input }) => placeOf(input)));
  return scripts.map(({ input, relative }, nr) => {
    if (isInspection) return { input, name: names[nr], output: null, page: null };
    const base = out === null ? input.replace(SCRIPT, '') : path.join(out, relative.replace(SCRIPT, ''));
    const ending = out === null ? '.deob.lua' : '.lua';
    const filesOf = output => (withPages ? [output, pageOf(output)] : [output]);
    let output = intoFile ? out : base + ending;
    for (let i = 2; filesOf(output).some(file => taken.has(identity(file))); i++) output = `${base}-${i}${ending}`; // a.lua and a.txt
    filesOf(output).forEach((file, i) => {
      if (places.has(placeOf(file))) throw new UsageError(`the ${i ? 'page' : 'result'} would overwrite the script ${path.normalize(file)}`);
      taken.add(identity(file));
    });
    return { input, name: names[nr], output, page: withPages ? pageOf(output) : null };
  });
}

module.exports = { planFiles };
