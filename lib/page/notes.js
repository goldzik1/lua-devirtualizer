'use strict';
/*
 * What is worth a look in a source, for the overview and for the notes at the lines.
 *
 *   gapsIn(source, tokens)  -> [{ what: 'gap', name, line, text }]   places that could not be recovered, like findings of ../inspect
 *                              The comment in front of them is the proof: comments of a script do not outlive the protection.
 *   notesOf(places)         -> Map: line -> { group, html: [note] }, one note per line and kind
 *   LABELS, groupOf(what)      what a kind is called, and the class that gives it a colour
 */
const { html, cut } = require('./text');
const { lineStarts } = require('../lang/parser');
const KINDS = require('../inspect/kinds');

const LABELS = { ...KINDS, gap: 'gap' };
// The colours say what sort of place it is, the label says which. A kind that is not here has the third colour, `own`.
const GROUPS = new Map([
  ['code', 'run'], ['command', 'run'], ['change', 'run'], ['hidden', 'run'], ['chat', 'net'], ['web', 'net'], ['address', 'net'], ['gap', 'gap'],
]);
const NAMES = 6; // that a note shows
const LENGTH = 200; // characters of a name in a note; the overview has all of them

const groupOf = what => GROUPS.get(what) || 'own';
const labelOf = what => (Object.hasOwn(LABELS, what) ? LABELS[what] : what);

/** Number of the line that a place is in */
function lineAt(starts, p) {
  let low = 0, high = starts.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= p) low = middle; else high = middle;
  }
  return low + 1;
}

function gapsIn(source, tokens) {
  const starts = lineStarts(source), gaps = [];
  const pieces = tokens.filter(({ k }) => k !== 'space');
  pieces.forEach(({ k, p, e }, i) => {
    if (k !== 'string' || i < 3 || !source.startsWith('devirtualizer: ', p + 1)) return;
    const [comment, name, bracket] = pieces.slice(i - 3, i);
    if (source.slice(name.p, name.e) !== 'error' || source[bracket.p] !== '(' || !source.startsWith('-- devirtualizer: ', comment.p)) return;
    gaps.push({ what: 'gap', name: source.slice(p + 16, e - 1), line: lineAt(starts, p), text: '' });
  });
  return gaps;
}

function note(what, places) {
  if (what === 'gap') return `<p class="n ${groupOf(what)}"><b>${labelOf(what)}</b> a part of the function is missing here</p>`;
  const names = [...new Set(places.map(({ name }) => name))], origins = [...new Set(places.map(({ from }) => from).filter(Boolean))];
  const shown = names.slice(0, NAMES).map(name => `<code>${html(cut(name, LENGTH))}</code>`).join(', ');
  const more = names.length > NAMES ? ` and ${names.length - NAMES} more` : '';
  const from = origins.length ? ` from ${origins.slice(0, NAMES).map(origin => `<code>${html(cut(origin, LENGTH))}</code>`).join(', ')}` : '';
  return `<p class="n ${groupOf(what)}"><b>${html(labelOf(what))}</b> ${shown}${more}${from}</p>`;
}

function notesOf(places) {
  const lines = new Map();
  for (const place of places) {
    if (!lines.has(place.line)) lines.set(place.line, new Map());
    const kinds = lines.get(place.line);
    if (kinds.has(place.what)) kinds.get(place.what).push(place); else kinds.set(place.what, [place]);
  }
  return new Map([...lines].map(([line, kinds]) => {
    const html = [...kinds].map(([what, list]) => note(what, list));
    return [line, { group: groupOf([...kinds.keys()][0]), html }];
  }));
}

module.exports = { gapsIn, notesOf, groupOf, labelOf, lineAt };
