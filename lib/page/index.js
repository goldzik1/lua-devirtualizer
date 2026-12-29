'use strict';
/*
 * The page of --html: a result for somebody who has to read and judge it, as one file that needs nothing else.
 *
 *   page({ name, source, entry }) -> text of the HTML file
 *     name    of the script, as text    source  the result, one character per byte    entry  its element of the report, see docs/command-line.md
 *
 * The same input gives the same page. Nothing here is recursive: the source can be nested as deeply as it likes.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { lineStarts } = require('../lang/parser');
const { tokens } = require('./tokens');
const { outline } = require('./outline');
const { code } = require('./code');
const { gapsIn, notesOf, lineAt } = require('./notes');
const { facts, reach, functions } = require('./overview');
const { htmlOf, attribute } = require('./text');

const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n').trim();
const STYLE = read('page.css'), SCRIPT = read('browser.js');

const hash = text => `'sha256-${crypto.createHash('sha256').update(text, 'utf8').digest('base64')}'`;

function page({ name, source, entry }) {
  const found = tokens(source, entry.dialect), starts = lineStarts(source), lines = starts.length - (source === '' || source.endsWith('\n') ? 1 : 0);
  const places = [...(entry.findings || []), ...gapsIn(source, found)], functionsFound = outline(source, found);
  const body = code(source, found, notesOf(places)), style = `${STYLE}\n${body.css}`;
  const policy = `default-src 'none'; style-src ${hash(style)}; script-src ${hash(SCRIPT)}; base-uri 'none'; form-action 'none'`;
  return `<!DOCTYPE html>
<html lang=en>
<head>
<meta charset=utf-8>
<meta http-equiv=Content-Security-Policy content="${policy}">
<meta name=viewport content="width=device-width, initial-scale=1">
<meta name=color-scheme content="light dark">
<meta name=referrer content=no-referrer>
<title>${attribute(name)}</title>
<style>${style}</style>
</head>
<body>
<a class=skip href=#code>Skip to the source</a>
<header id=top>
<h1>${htmlOf(name)}</h1>
${facts(entry, lines)}
${reach(entry, places, lines)}
</header>
<div class=bar>
<a href=#top>${htmlOf(name)}</a><span id=where></span><span id=count role=status></span>
<button id=prev hidden>Previous <span>note </span><kbd>p</kbd></button>
<button id=next hidden>Next <span>note </span><kbd>n</kbd></button>
</div>
<div class=desk>
<nav aria-labelledby=functions><details open><summary><h2 id=functions>Functions <span class=count>${functionsFound.length}</span></h2></summary>
<p id=find hidden><label for=filter>Filter</label> <input id=filter type=search autocomplete=off spellcheck=false><kbd>/</kbd></p>
<p id=none hidden>No function has this in its name.</p>
${functions(functionsFound, p => lineAt(starts, p))}
</details></nav>
<main id=code tabindex=-1 aria-label="Source of ${attribute(name)}" translate=no>${body.html}</main>
</div>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

module.exports = { page };
