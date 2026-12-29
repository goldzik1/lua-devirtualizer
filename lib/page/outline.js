'use strict';
/*
 * The functions of a source, found by its tokens: the page is made where the stack is not deep, and a parser needs one.
 *
 *   outline(source, tokens) -> [{ name, isCallback, depth, p, e }]   in the order of the source; p..e = from `function` to `end`
 *
 * The name is what the source says: `function M.a:b()`, `local function f`, `f = function`, `{ key = function }`. A function that is handed to a call
 * gets the name of that call, with the text in front of it if there is one: RegisterNetEvent "bank:pay". Tables that describe a menu have a key like
 * `callback` in each of them, so the title in the same table is added: callback "Buy". One that is returned is called `return function`. A function
 * with no name of any kind is left out, and those inside of it count as functions of the one around it.
 */
const { cut } = require('./text');

const OPENS = new Set(['do', 'repeat']), CLOSES = new Set(['end', 'until']);
const CLOSING = { '(': ')', '[': ']', '{': '}' };
// Behind one of these stands an expression, so an `if` there is the one of Luau, which has no `end`
const BEFORE_VALUE = new Set(['and', 'or', 'not', 'in', 'return', 'if', 'elseif', 'while', 'until', '=', '(', '[', '{', ',', '..', '+', '-', '*', '/',
  '//', '%', '^', '#', '&', '|', '~', '<<', '>>', '<', '>', '<=', '>=', '==', '~=', '+=', '-=', '*=', '/=', '//=', '%=', '^=', '..=']);
const LONGEST = 60;
const CATCHES = new Set(['pcall', 'xpcall']); // these say nothing about the function they call, and some scripts have hundreds of them
const TITLE = /^(?:name|title|text|label)$/i;

class Reader {
  constructor(source, tokens) {
    this.tokens = tokens.filter(({ k }) => k !== 'space' && k !== 'comment');
    this.words = this.tokens.map(({ p, e }) => (e - p > 200 ? source.slice(p, p + 200) : source.slice(p, e)));
  }

  kind(i) { return i >= 0 && i < this.tokens.length ? this.tokens[i].k : ''; }

  /** The name that ends at token i, "a.b:c"; { name: '', from: i + 1 } when there is none. Of a.b().c it is the last part, "c". */
  nameBefore(i) {
    const parts = [];
    let from = i + 1;
    while (this.kind(from - 1) === 'name') {
      parts.unshift(this.words[--from]);
      if (this.words[from - 1] !== '.' && this.words[from - 1] !== ':') break;
      parts.unshift(this.words[--from]);
    }
    if (parts.length && this.kind(from) !== 'name') parts.shift();
    return { name: parts.join(''), from };
  }

  /** The name in `X = function`, for a function at token i. bracket: the one around it */
  assigned(i, bracket) {
    if (this.words[i - 1] !== '=') return '';
    if (this.words[i - 2] === ']' && (this.kind(i - 3) === 'string' || this.kind(i - 3) === 'number') && this.words[i - 4] === '[') {
      const { name } = this.nameBefore(i - 5);
      return `${name}[${this.words[i - 3]}]`;
    }
    const { name, from } = this.nameBefore(i - 2);
    // a, b = function: that one belongs to a
    return this.words[from - 1] === ',' && (!bracket || bracket.word !== '{') ? '' : name;
  }

  declared(i) {
    let end = i + 1;
    while (this.kind(end) === 'name' || this.words[end] === '.' || this.words[end] === ':') end++;
    return this.words.slice(i + 1, end).join('');
  }

  /** The call that a function at token i is handed to: event:Connect, RegisterNetEvent "name" */
  call(bracket) {
    if (!bracket || bracket.word !== '(') return '';
    const { at } = bracket, { name } = this.nameBefore(at - 1), hasText = this.kind(at + 1) === 'string' && this.words[at + 2] === ',';
    if (CATCHES.has(name)) return '';
    return name && hasText ? `${name} ${this.words[at + 1]}` : name;
  }
}

function outline(source, tokens) {
  const reader = new Reader(source, tokens), { words } = reader;
  const found = [], blocks = [], brackets = [], choices = []; // choices: the `if` of Luau that are expressions and still wait for their `else`
  let depth = 0, isChoice = false; // isChoice: the next token is a value because it stands behind `then` or `else` of such an `if`

  /** The bracket that this place stands in; null when a function or another block has begun inside of it */
  const around = () => {
    const bracket = brackets[brackets.length - 1];
    return bracket && bracket.level === blocks.length ? bracket : null;
  };
  const isInTable = bracket => Boolean(bracket) && bracket.word === '{';
  const closeBracket = ({ title, entries }) => {
    if (title) for (const entry of entries) entry.name = cut(`${entry.name} ${title}`, LONGEST);
  };
  const begin = i => {
    const bracket = around(), callback = reader.call(bracket);
    const assigned = reader.assigned(i, bracket), returned = words[i - 1] === 'return' ? 'return function' : '';
    const name = reader.declared(i) || assigned || callback || returned;
    if (!name) return {};
    const isCallback = name === callback || name === returned;
    const entry = { name: cut(name, LONGEST), isCallback, depth: depth++, p: reader.tokens[i].p, e: source.length };
    found.push(entry);
    if (assigned && isInTable(bracket)) bracket.entries.push(entry);
    return { entry };
  };
  const close = i => {
    const block = blocks.pop();
    if (block && block.entry) {
      block.entry.e = reader.tokens[i].e;
      depth--;
    }
    while (choices.length && choices[choices.length - 1] > blocks.length) choices.pop();
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i], isValue = isChoice || BEFORE_VALUE.has(words[i - 1]), kind = reader.kind(i);
    isChoice = false;
    if (kind === 'keyword') {
      const inChoice = choices.length && choices[choices.length - 1] === blocks.length;
      if (word === 'function') blocks.push(begin(i));
      else if (word === 'if') (isValue ? choices : blocks).push(isValue ? blocks.length : {});
      else if (OPENS.has(word)) blocks.push({});
      else if (CLOSES.has(word)) close(i);
      else if (inChoice && (word === 'then' || word === 'else')) {
        isChoice = true;
        if (word === 'else') choices.pop();
      }
    } else if (kind === 'symbol') {
      if (Object.hasOwn(CLOSING, word)) brackets.push({ word, at: i, level: blocks.length, title: '', entries: [] });
      else if (brackets.length && CLOSING[brackets[brackets.length - 1].word] === word) closeBracket(brackets.pop());
    } else if (kind === 'name' && TITLE.test(word) && words[i + 1] === '=' && reader.kind(i + 2) === 'string') {
      const bracket = around();
      if (isInTable(bracket)) bracket.title = bracket.title || words[i + 2];
    }
  }
  return found;
}

module.exports = { outline };
