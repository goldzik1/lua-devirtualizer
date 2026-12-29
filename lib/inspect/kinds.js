'use strict';
// What --inspect looks for, the most dangerous first, and what the tool calls it. docs/command-line.md explains each of them.
module.exports = {
  code: 'loads code',
  command: 'runs a command',
  change: 'changes functions',
  chat: 'chat address',
  web: 'web request',
  file: 'uses files',
  person: 'identifies people',
  settings: 'reads settings',
  hidden: 'computed name',
  data: 'encoded data',
  address: 'address',
};
