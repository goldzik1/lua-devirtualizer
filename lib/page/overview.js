'use strict';
/*
 * The head of the page.
 *
 *   facts(entry, lines)     -> HTML of what the report says about the result
 *   reach(entry, places, lines)  -> HTML of the places: for every kind a strip that stands for the whole source, with a stroke at every place
 *   functions(list, lineOf) -> HTML of the outline
 */
const { html, htmlOf, cut } = require('./text');
const { groupOf, labelOf } = require('./notes');
const { contents, HOSTS, readable } = require('../cli/console');

const PROOF = 'A script can build names and addresses while it runs, so a list like this is never complete.';
const STRIP = 1000; // places on a strip that can be told apart
const PREVIEW = 12; // names behind a kind
const NESTED = 12; // levels of the outline, browsers do not like lists in lists without an end

const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const text = value => htmlOf(readable(String(value))); // messages can hold bytes of the script
const list = items => `<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>`;

function comparison({ verdict, differences = [] }) {
  const shown = differences.map(({ type, original, output }) => {
    const sides = [original && `script <code>${text(original)}</code>`, output && `result <code>${text(output)}</code>`].filter(Boolean);
    return `${text(type)}: ${sides.join(', ')}`;
  });
  return `${text(verdict)}${shown.length ? `<details><summary>${plural(shown.length, 'difference')}</summary>${list(shown)}</details>` : ''}`;
}

/** [label, HTML], without the ones there is nothing to say about */
function rows(entry, lines) {
  const { state, version, profile, virtualised, inside = [], removed = [], conversation = [] } = entry;
  const isLost = inside.some(({ error }) => error), host = virtualised && profile ? ` for ${HOSTS[profile] || profile}` : '';
  const isWhole = state === 'ok' && !entry.empty, all = entry.functions === 1 ? '' : 'all ';
  const result = isWhole ? `${plural(entry.functions, 'function')}, ${all}recovered` : contents(entry);
  return [
    ['Result', text(result)],
    ['Problem', entry.problem && text(entry.problem)],
    ['Made with', text(`Luraph${version ? ` ${version}` : ''}${host}`)],
    ['Size', plural(lines, 'line')],
    ['Programs', entry.programs && `${Number(entry.programs)} protected programs in one file`],
    ['Inside', inside.length && `${plural(inside.length, 'protected script')} in this one${isLost ? ', not all could be recovered' : ''}`],
    ['Damage', entry.repaired && text(entry.repaired)],
    ['Removed', removed.length && removed.map(({ what, count }) => `${text(what)} (${Number(count)})`).join(', ')],
    ['Loader', entry.added && `${plural(Number(entry.added), 'statement')} added by somebody, in front of the program`],
    ['Comparison', entry.verify && comparison(entry.verify)],
    ['Before it stopped', conversation.length && list(conversation.map(line => `<code>${text(line)}</code>`))],
  ].filter(([, content]) => content);
}

const row = ([label, content]) => `<div><dt>${label}</dt><dd>${content}</dd></div>`;
const facts = (entry, lines) => `<dl class=facts>${rows(entry, lines).map(row).join('\n')}</dl>`;

const strip = (places, lines) => {
  const strokes = new Set(places.map(({ line }) => Math.round((line - 0.5) / Math.max(1, lines) * STRIP)));
  return `<svg viewBox="0 0 ${STRIP} 10" preserveAspectRatio=none aria-hidden=true><path d="${[...strokes].map(x => `M${x} 0v10`).join('')}"/></svg>`;
};

function placeOf({ what, name, line, text: excerpt, from }) {
  const nr = Number(line);
  const origin = from ? ` <span>from <code>${html(from)}</code></span>` : '';
  const context = excerpt && what !== 'address' ? ` <code class=e>${html(excerpt)}</code>` : '';
  return `<li><a href=#L${nr}><b>${nr}</b> <code>${html(name)}</code>${origin}${context}</a></li>`;
}

function kind(what, places, lines) {
  const names = [...new Set(places.map(({ name }) => name))];
  const preview = names.slice(0, PREVIEW).map(name => html(cut(name, 120))).join(', ');
  const label = `<b>${html(labelOf(what))}</b> <span class=count>${places.length}</span> <span class=names>${preview}</span>`;
  const items = places.map(placeOf).join('\n');
  return `<details class="kind ${groupOf(what)}"><summary>${label}${strip(places, lines)}</summary><ul>${items}</ul></details>`;
}

function reach(entry, places, lines) {
  const kinds = new Map();
  for (const place of places) if (kinds.has(place.what)) kinds.get(place.what).push(place); else kinds.set(place.what, [place]);
  const hasFindings = places.some(({ what }) => what !== 'gap');
  const notes = [];
  if (entry.unreached) notes.push('The program itself was not reached, so there is nothing of it to search.');
  else if (!entry.findings) notes.push('The places where it reaches outside could not be listed. The problem is named above.');
  else if (hasFindings) notes.push(`None of this is bad by itself. ${PROOF}`);
  else notes.push(`Nothing was found that reaches outside of it. ${PROOF}`);
  if (!entry.unreached && entry.state === 'incomplete') notes.push('Gaps could not be searched.');
  const scale = kinds.size ? `<p class=scale aria-hidden=true><span>line 1</span><span>${lines}</span></p>` : '';
  return `<section class=reach aria-labelledby=reach><h2 id=reach>What the script reaches</h2>\n<p>${notes.join(' ')}</p>\n${
    scale}${[...kinds].map(([what, group]) => kind(what, group, lines)).join('\n')}</section>`;
}

function functions(found, lineOf) {
  let out = '', level = -1;
  for (const { name, isCallback, depth, p, e } of found) {
    const next = Math.min(depth, NESTED);
    if (next > level) out += '<ul>'.repeat(next - level);
    else out += `</li>${'</ul></li>'.repeat(level - next)}`;
    const line = lineOf(p);
    out += `<li><a href=#L${line} data-e=${lineOf(e - 1)}${isCallback ? ' class=cb' : ''}><span>${html(name)}</span> <b>${line}</b></a>`;
    level = next;
  }
  return out ? `${out}</li>${'</ul></li>'.repeat(level)}</ul>` : '<p>No function here has a name.</p>';
}

module.exports = { facts, reach, functions };
