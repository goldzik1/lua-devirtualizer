'use strict';
/*
 * The source as HTML: one element per line, in groups that the browser only lays out when they come into view.
 *
 *   code(source, tokens, notes) -> { html, css }
 *     notes  of notes.js    css  the heights the groups probably have, for as long as they are not laid out, and room for the notes
 *
 * The numbers of the lines are attributes that the style sheet shows, and notes cannot be selected: neither is part of copied code.
 */
const { html } = require('./text');

const CLASS = { comment: 'c', string: 's', number: 'd', keyword: 'k' };
const VALUES = new Set(['nil', 'true', 'false']); // they read like numbers, not like structure
const GROUP = 120; // lines; a multiple of the stripes in page.css
const ROW = 1.25, NOTE = 1.75; // rem, see page.css
const WIDTH = 120, LONG = 2400, LONG_ROWS = 12; // characters in a row, and from where on a line gets a box of its own that scrolls

/** Names that are defined or called here have a colour */
const classOfName = (source, end, isDefined) => (isDefined || /[("'{`]/.test(source[end]) || source.startsWith(' {', end) ? 'f' : '');

const NONE = { html: [] };

class Lines {
  constructor(notes) {
    this.notes = notes;
    this.groups = [];
    this.heights = new Set();
    this.counts = new Set(); // of notes at one line
    this.group = { html: '', height: 0 };
    this.nr = 0;
    this.line = '';
    this.length = 0;
  }

  /** One piece of source of one colour; a line break ends the line. */
  add(text, name) {
    let from = 0;
    for (let end; (end = text.indexOf('\n', from)) >= 0; from = end + 1) {
      this.piece(text.slice(from, end), name);
      this.endLine();
    }
    this.piece(text.slice(from), name);
  }

  piece(text, name) {
    if (!text) return;
    this.line += name ? `<i class=${name}>${html(text)}</i>` : html(text);
    this.length += text.length;
  }

  endLine() {
    const nr = ++this.nr, { group, html: notes } = this.notes.get(nr) || NONE, isLong = this.length > LONG;
    const names = [notes.length && `m ${group} t${notes.length}`, isLong && 'l'].filter(Boolean).join(' ');
    const content = names ? `<div${isLong ? ' tabindex=0' : ''}>${this.line}\n</div>` : `${this.line}\n`;
    this.group.html += `<div id=L${nr} data-n=${nr}${names && ` class="${names}"`}>${notes.join('')}${content}</div>`;
    if (notes.length) this.counts.add(notes.length);
    this.group.height += Math.min(Math.ceil(this.length / WIDTH) || 1, LONG_ROWS) * ROW + notes.length * NOTE;
    this.line = '';
    this.length = 0;
    if (nr % GROUP === 0) this.endGroup();
  }

  endGroup() {
    if (!this.group.html) return;
    const height = Math.ceil(this.group.height / 5) * 5; // few different ones
    this.heights.add(height);
    this.groups.push(`<div class="g h${height}">${this.group.html}</div>`);
    this.group = { html: '', height: 0 };
  }
}

function code(source, tokens, notes) {
  const lines = new Lines(notes);
  let start = 0, last = ''; // start: of the text without a colour that is not written yet; last: the keyword or name before this one
  for (const token of tokens) {
    const { k, p, e } = token, word = k === 'keyword' || k === 'name' ? source.slice(p, e) : '';
    const name = k === 'name' ? classOfName(source, e, last === 'function') : VALUES.has(word) ? 'd' : CLASS[k];
    if (word || source[p] === '(') last = word;
    if (!name) continue;
    lines.add(source.slice(start, p));
    lines.add(source.slice(p, e), name);
    start = e;
  }
  lines.add(source.slice(start));
  if (lines.length) lines.endLine();
  lines.endGroup();
  const css = [...lines.heights].map(h => `.h${h}{contain-intrinsic-block-size:auto ${h}rem}`);
  css.push(...[...lines.counts].map(n => `.t${n}::before{top:${n * NOTE}rem}`)); // the number stands beside the code
  return { html: lines.groups.join(''), css: css.join('') };
}

module.exports = { code };
