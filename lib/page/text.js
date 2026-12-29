'use strict';
// Text of a script as HTML. All of it is hostile: nothing may leave its place in the page, and nothing may look like something else than it is.
//
//   html(bytes)      one character per byte; UTF-8 is decoded, other bytes and characters that nobody can see are shown as a mark
//   htmlOf(text)     the same for a text that is decoded already, such as the name of a file
//   attribute(text)  a decoded text for an attribute in quotes, with marks as plain text
//   cut(bytes, n)    the first n bytes and "...", without a half character at the end
//
// What is behind a mark is not in the page, so it cannot turn the direction of a line, and copied code does not carry it on.
// Letters that are written from right to left turn the digits, dots and slashes between them as well, and the host of an address would be another
// one. So words of them stand in elements of their own: they read as they should, and everything around them keeps the order of the source.

const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };
const UTF8 = ['[\\xc2-\\xdf][\\x80-\\xbf]', '\\xe0[\\xa0-\\xbf][\\x80-\\xbf]', '\\xed[\\x80-\\x9f][\\x80-\\xbf]',
  '[\\xe1-\\xec\\xee\\xef][\\x80-\\xbf]{2}', '\\xf0[\\x90-\\xbf][\\x80-\\xbf]{2}',
  '[\\xf1-\\xf3][\\x80-\\xbf]{3}', '\\xf4[\\x80-\\x8f][\\x80-\\xbf]{2}'].join('|');
// Characters that belong together stay together, so a run is decoded as a whole. The digit in front is for the ones in a box: 1, U+FE0F, U+20E3.
const BYTES = new RegExp(`[0-9#*]?(?:${UTF8}){1,1000}|[&<>"'\\x00-\\x08\\x0b-\\x1f\\x7f-\\xff]`, 'g');
// Controls, direction marks, zero width, private use, spaces that look like others, characters without a shape
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u2800\ufffc]/u;
// U+FE0F asks for the coloured form of the character in front of it. It is common there, and hidden everywhere else.
const COLOURED = /(?<=(?![0-9#*]|\p{Emoji_Presentation})\p{Emoji})\ufe0f|(?<=[0-9#*])\ufe0f(?=\u20e3)/u;
// Accents are stacked, and enough of them reach other lines. Hardly any text needs more than three.
const STACKED = /(?<=[\p{Mn}\p{Me}]{3})[\p{Mn}\p{Me}]/u;
const SPECIAL = new RegExp(`[&<>"']|(?![\\t\\n]|${COLOURED.source})${HIDDEN.source}|(?!\\ufe0f)${STACKED.source}`, 'gu');
const RIGHT = '[\\u0590-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufeff\\u{10800}-\\u{10fff}\\u{1e800}-\\u{1efff}]+'; // written from right to left
const WORDS = new RegExp(`${RIGHT}(?: ${RIGHT})*`, 'gu');

const hex = (n, digits) => n.toString(16).toUpperCase().padStart(digits, '0');
const mark = text => `<i class=x>${text}</i>`;
const nameOf = c => (c < ' ' || c === '\x7f' ? `\\x${hex(c.charCodeAt(0), 2)}` : `U+${hex(c.codePointAt(0), 4)}`);
const escape = text => text.replace(SPECIAL, c => ENTITY[c] || mark(nameOf(c)));
const separate = markup => markup.replace(WORDS, words => `<bdi>${words}</bdi>`);

const html = bytes => separate(bytes.replace(BYTES, found => {
  if (found.length > 1) return escape(Buffer.from(found, 'latin1').toString('utf8'));
  return ENTITY[found] || mark(`\\x${hex(found.charCodeAt(0), 2)}`);
}));

const htmlOf = text => separate(escape(text));
const attribute = text => text.replace(SPECIAL, c => ENTITY[c] || `[${nameOf(c)}]`);

const cut = (bytes, length) => (bytes.length > length ? `${bytes.slice(0, length).replace(/[\xc0-\xff][\x80-\xbf]*$/, '')}...` : bytes);

module.exports = { html, htmlOf, attribute, cut };
