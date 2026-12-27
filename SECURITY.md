# Security

## A hole in the tool

The tool runs a part of the script it reads, inside of a restricted process, see [Safety](README.md#safety). If you find a script that gets out of the runtime, reads or writes files, or reaches the network, please [report it in private](https://github.com/goldzik1/lua-devirtualizer/security/advisories/new) and not in an issue. A small script that you wrote yourself and that shows the problem helps most.

Known limits are listed under [Safety](README.md#safety), and `test/attempts.js` has the ways out that are tested already.

## Misuse and rights

This tool is for analysing scripts that you own or may analyse, see [permitted use](README.md#permitted-use). If something in this repository belongs to you and should not be here, use the [form for rights holders](https://github.com/goldzik1/lua-devirtualizer/issues/new?template=rights.yml) or the private way above. Both reach the maintainer directly.
