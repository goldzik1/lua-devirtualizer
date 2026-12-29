# Command line

```
node deob.js <file|directory>... [options]
```

This page describes the options, where results go, what the messages mean, and the format of the report. `node deob.js --help` prints a short version.

## Options

| Option | Meaning |
|---|---|
| `-o`, `--out <path>` | where the result goes: a file for one script, otherwise a directory. Default: `<name>.deob.lua` beside the script |
| `-j`, `--jobs <n>` | scripts processed at the same time. Default: two thirds of the processor cores; fewer while the scripts need more memory than there is |
| `-t`, `--timeout <s>` | time limit per script in seconds. Default: 300. What was recovered by then is written, the rest is marked as missing |
| `--dialect <name>` | syntax of the output: `auto`, `luau`, `lua51`, `lua52`, `lua53`, `lua54`, `luajit` or `cfx`. Default: `auto`, the one of the script's host |
| `--inspect` | do not write the source, only list what the script reaches, see [below](#inspection) |
| `--html` | also write a page beside the result that shows it with colours, notes and a list of its functions, see [below](#page) |
| `--keep-protection` | leave the code in the output that the protector has added |
| `--no-rename` | keep `v1`, `v2`, ... instead of names guessed from the way values are used |
| `--verify` | run the script and the result in a mock host and compare what they do. Takes up to two minutes per script |
| `--report <file>` | write details about every script as JSON, see below |
| `--no-sandbox` | give the processes that run code of a script all your rights, for systems where Node.js cannot restrict them, see [below](#restricted-processes) |
| `-q`, `--quiet` | only print what went wrong |
| `-v`, `--version` | version of this tool |
| `-h`, `--help` | the short version of this table |

## Input and output

- A file is read whatever its name is. Directories are searched for `.lua`, `.luau` and `.txt` files, including subdirectories. Left out are `node_modules`, directories whose name begins with a dot, directories behind a link, and results of this tool. [`--inspect`](#inspection) leaves none of them out.
- `*` and `?` work in the last part of a path on every system.
- Without `--out` the result is written beside the script as `<name>.deob.lua`.
- With one script, `--out` is the file to write. With an existing directory, a path that ends in `/`, several scripts or a directory as input, it is a directory; the tree of the input is kept below it.
- With `--html` the page has the name of the result with the extension `.html`: `<name>.deob.html` beside the script, or beside the file of `--out`. So `--out` itself cannot end in `.html` then.
- Two scripts never share a result: `a.lua` and `a.txt` become `a.lua` and `a-2.lua`. A script is never overwritten, neither by a result nor by a page.
- Strings in Lua are bytes. The result contains the same bytes as the script did, so text in UTF-8 stays readable, and other encodings are not converted.

## Several scripts

Scripts are processed at the same time, as many as `--jobs` says, but never more than fit into the free memory: a script of 200 KB needs up to 0.8 GB, one of 1.5 MB up to 3.6 GB. The largest ones are done first, so the messages do not appear in the order of the input; the report keeps it. With `--jobs 1` everything happens in that order. For a script from a directory, the line says where below that directory it is, because `server.lua` alone would not tell much. With several directories it has the whole path.

## Restricted processes

Code of a script only runs in processes that can read the directory `lib` of this tool and nothing else, and that cannot write files or start programs. Node.js denies them the network from version 25 on; in older versions the tool takes away the functions that lead to it. On Windows a path such as `\\server\share\x` still leads to a server, in every version. Of your environment variables they get `LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH` and `LUA_JS_STACK`; on Windows Node.js always adds some more, such as `PATH`, `TEMP` and `USERNAME`. [Safety](../README.md#safety) in the README says what all this is good for and where it ends.

When Node.js cannot restrict a process like that, the script is not run and the line says `Node.js could not restrict the rights of its process`. This happens when the tool is

- in a directory with a `*` in its path, or with a comma before Node.js 20.7
- on a network path such as `\\server\share`. With a drive letter for it the tool works.
- on Windows in a path of more than 250 characters

The best solution is another directory for the tool. `--no-sandbox` does without the restrictions: the processes have all your rights then, and the tool says so on the standard error output, also with `--quiet`.

## Inspection

`--inspect` answers one question: what does this script do outside of itself? It works in memory and writes no source. Scripts without protection are read as they are, so a whole folder can be checked at once. No directory in it is left out: `node_modules`, `.cache`, what links point to, and results of this tool are searched as well. Only files that end in `.lua`, `.luau` or `.txt` are read there. Others get no line, also not the JavaScript files that a FiveM resource can have; a script with another ending is read when you name it. `--inspect` does not go together with `--out`, `--verify` and `--html`.

| Printed as | `what` in the report | What is found |
|---|---|---|
| `loads code` | `code` | `load`, `loadstring`, `loadfile`, `dofile`, `require` with a number that the script contains, and their relatives, also when `pcall`, `task.spawn` or a coroutine calls them; `queue_on_teleport`, whose code runs on the next server; native code of `package.loadlib`, `ffi.load` and `ffi.C` |
| `runs a command` | `command` | `os.execute`, `io.popen`, `ExecuteCommand` |
| `changes functions` | `change` | `hookfunction`, `hookmetamethod`, `debug.setupvalue` and others that change functions which belong to somebody else, and `setreadonly` in a script that uses `getrawmetatable`. Each name once |
| `chat address` | `chat` | the address of a Discord webhook or a Telegram bot, each one once: messages can be sent there. The host can be unknown: `https://…/api/webhooks/1/x` |
| `web request` | `web` | `PerformHttpRequest`, the requests of `HttpService`, `socket.http` and others, and `SetHttpHandler`, which answers requests from outside |
| `uses files` | `file` | `io.open`, `SaveResourceFile`, `LoadResourceFile`, `os.remove`, `writefile` and others |
| `identifies people` | `person` | `GetPlayerIdentifiers`, `GetPlayerEndpoint`, `gethwid`, `GetClientId`, `GetCountryRegionForPlayerAsync` and others, and the addresses of services that tell the public IP address |
| `reads settings` | `settings` | `GetConvar`, `os.getenv` |
| `computed name` | `hidden` | a global function, or one of `os` or `io`, is picked by a name that is only known at run time: `_G[name]`, `rawget(_G, name)`, `os[name]` |
| `encoded data` | `data` | a text of 200 characters or more without a space |
| `address` | `address` | all other web addresses and IP addresses, each one once. One that the script puts together is listed as a whole when all of its parts are known |

A place counts when it names such a function, even if nothing is called there. A name counts once per line, `loads code` once per line and origin. A constant text that a loader gets is searched as well, at most two levels deep; what it reaches stands at the line of the loader. None of this is bad by itself: a shop needs requests and files. The list says where to look. A script can build names and addresses while it runs, and gaps of an `incomplete` script are not searched, so an empty list is no proof that a script is harmless. Neither is `not protected with Luraph`: the tool refuses scripts of about 15 other protectors, but one that it does not know can hide everything. What only the loader and the protection code do is not listed; when the program itself is not reached, the requests and messages before that are printed instead.

Behind `loads code` the line also says where the code comes from, as far as the script tells: `load(body)()  <- https://a.example/x`. It is left out when the line shows the address or the file anyway; the report always has it, as `from`.

| `from` | The code is |
|---|---|
| `https://a.example/x` | the answer of a request to this address. An address without a scheme such as `https://`, or with spaces or quotes in it, is written as `a web request to "..."` |
| `file "a.lua"`, `file "a.lua" of resource "shop"` | read from this file |
| `event "x"` | an argument of this event: whoever can trigger the event decides what runs. For a network event that can be every player |
| `asset 1234567` | an asset of Roblox, or a part of it |
| `text in the script` | written in the script itself |
| `text built at run time` | put together by the script from its own texts and numbers, by a decoder for example |

Parts that are not known are written as `…`: `https://a.example/…`. When nothing of an address or a name is known, it says `a web request`, `a file`, `an event` or `an asset`. A value that can come from several places has up to three of them with `or` between them. `or …` at the end says that there is more: other places, or a part of the code whose origin is not known. When code can come from outside, or a part of it does, `from` names only what comes from outside: a text of the script that is used instead or beside it is not mentioned. Quotes inside of a name are written as `\"`.

The search follows variables, fields of tables, functions of the script and calls such as `pcall`. When one of the possible values is not known, there is no `from`; then the code can come from anywhere. That is also so when others can call or replace a function of the script, or fill a list that a decoder reads: when its table is returned, handed to a function that is not known, or read under a name that is only known at run time. When a script puts its own function in place of one of the host, `PerformHttpRequest` for example, only what that function does counts, not the address in the call. When it hooks a method of `game`, or has a function of its own for hosts without one, `request or function(o) ... end`, the address is followed by `or …`.

All of this is about one script at a time. The scripts of a FiveM resource share their global variables, so a function or a text that one of them keeps in a global variable can be used or replaced by another one. When a script has global functions that load code, look at the other scripts of its resource as well.

The line numbers are those of the readable script, as the tool writes it without `--inspect`.

After several scripts the last lines say once more which of them load code that is not in them, and from where. Those for which the tool cannot tell have a list of their own:

```
300 of 300 scripts inspected completely (6.0 s)
1 script loads code from elsewhere:
  resources/daily/server.lua:15  https://updates.example.com/daily.lua?for=…
  resources/daily/server.lua:62  event "daily:sync"
1 script loads code, and the tool cannot tell from where:
  resources/menu/client.lua:8  load(menu.onOpen)()
Names can be built at run time, so a script can reach more than its list says.
```

## Page

`--html` writes a page beside the result, for somebody who has to read the script and judge it. It is one file that needs no other one and makes no requests, so it can be opened from the disk and sent to somebody else.

- The head says what is known about the result, and lists the places where the script reaches outside of itself. It is the list of [`--inspect`](#inspection), and what is said there holds here as well: none of this is bad by itself, and an empty list is no proof. Each kind has a strip that stands for the whole source, with a stroke at every place. A click on a kind opens its list, and a click on a strip leads to the nearest place.
- The source has colours and the line numbers of the `.lua` file. Notes stand above the line they are about, also where a gap is. Numbers and notes are not part of the code that you select and copy. Every line has an address of its own, such as `shop.deob.html#L12`.
- The list of functions shows their names, how they are nested, and their lines. A function without a name that is handed to a call has the name of that call: `RegisterNetEvent "shop:buy"`. One that is returned is called `return function`. The others without a name are left out, and so are those that `pcall` calls.
- Text of the script is only shown. Addresses are no links. Characters that cannot be seen or that change the direction of a line are written as their number in a box, such as `U+202E`, and bytes that are not UTF-8 as `\xE9`. A letter has at most three accents, the others are numbers too, because they would be drawn over other lines. Words that are written from right to left are shown that way, and what stands between them keeps its place. Copied code contains what is shown.
- A line of more than 2,400 characters is shown in a box that scrolls.

The page follows the light or dark setting of the system. It can be read without JavaScript, which adds some comfort:

| Key | Meaning |
|---|---|
| `n`, `p` | next and previous line with a note |
| `/` | filter the list of functions; `Esc` ends that |

With `--verify` the page also shows how the comparison ended. When the page could not be made or written, or the list of places could not be made, the source is written anyway, and the line of the script and `problem` in the report say what is missing.

## Messages

One line per script is written to the standard output:

| Label | Meaning |
|---|---|
| `ok` | every function was recovered |
| `no VM` | the script was packed by Luraph, but its code was not virtualised; it was only unpacked and formatted. With `--inspect` also a script in which no protection was found: it is read as it is |
| `incomplete` | some functions have gaps, or a part of the work was left out. The rest of the script is there; a gap is marked with `error("devirtualizer: ...")` at its place. Or another protected script inside of this one could not be recovered: then its loader is still in the result |
| `different` | only with `--verify`: every function was recovered, but the result does not do the same as the script |
| `FAILED` | there is no result, the line says why: the file is damaged, it is not protected with Luraph, or the time was up before its program was found. For about 15 other protectors the line also names the one that was used |

On a terminal, a status line shows what is being done with the scripts in work. It goes to the standard error output and does not appear in a file or pipe.

| Exit code | Meaning |
|---|---|
| 0 | everything was recovered completely, with `--verify` nothing behaved differently, and with `--html` every page was written |
| 1 | at least one script failed or could not be read, has gaps, behaves differently, or has no page although `--html` was given. Also when whoever reads the messages stops before the end, as `head` does |
| 2 | wrong usage, or a result could not be written |

`--verify` runs the script and the result in the same mock host and compares calls, assignments and printed text; what the loader and the protection of the script do is left out. Every script runs twice, with different answers for what the host can only guess, and up to 25 seconds each. Such a run only covers the code it reaches: `same` is no proof. The verdict is added to the line of the script; when the two differ, a comment at the head of the result says so as well.

The clock of the mock host starts at 2025-01-01. When the key of a program depends on the date or on the answer of a server, the tool does not look for that key: the script counts as `incomplete`, and `unreached` in the report says what the script asked for. No request is ever sent.

## Report

`--report <file>` writes a JSON array with one object per script, in the order of the input.

| Field | Content |
|---|---|
| `input`, `output` | paths; `output` is `null` when nothing was written |
| `state` | `ok`, `plain` (no VM), `incomplete` or `failed` |
| `error` | the message, or `null` |
| `stack` | only for internal errors, also those that cost only a part of the result: where it happened; or what the process of the script printed when it could not start or ended early. Please add it to a bug report, but not the script, unless it is yours. Paths in it can contain your user name |
| `attempts` | only when the script could not be started: what went wrong on each host that was tried |
| `version` | version in the header of the script, or `null` |
| `profile` | host the script was made for: `roblox`, `fivem`, `luajit`, `lua51`, `lua53`, `lua54` |
| `dialect` | syntax of the result |
| `virtualised` | `false` when there was no VM |
| `empty` | `true` when the protected script contains no code at all |
| `corrected` | only when no host can load the script because Luraph left out the parentheses of `("text"):find(...)`: in how many places. They are added before anything else is done, and a comment at the head of the result says so |
| `repaired` | only when the file was damaged on its way, so that no host can load it, and nothing of the script is missing: what was wrong. That can be a header without the line breaks behind it, something that follows the end of the script, a script inside of a JSON text, spaces that a web page has turned into no-break spaces, or a `wait()` that somebody has put into the loader. The result is made from the script without the damage, and a comment at its head says so |
| `added` | number of statements that somebody put into the loader of the protected script, which load further code from elsewhere. They are in front of the program, behind a comment |
| `functions`, `complete`, `incomplete` | functions of the script, how many of them have no gaps, and how many have some |
| `protection` | functions that belong to the protection and are not counted above |
| `programs` | number of protected programs, when the file consists of more than one; the counts above are sums then |
| `inside` | only when the script has other protected scripts inside of it, in its code or in a text for `loadstring`, because its author has protected code that was protected before, or did not protect the statements around it: an object for each, `{ functions, complete }`, or `{ error }` with the reason when it could not be recovered. The counts above include them, and a missing one counts as a function with a gap. In the result a comment marks their places; a text becomes the source of its script |
| `findings` | only with `--inspect` and `--html`: `[{ what, name, line, text, from? }]`, see [Inspection](#inspection). It is missing when the search failed |
| `page` | only with `--html`: path of the page, or `null` when there is none |
| `unprotected` | only with `--inspect`: `true` for a script in which no protection was found |
| `failures` | the gaps: `[{ fn, block, msg }]` |
| `unreached` | only when the script starts with a prologue that did not get to the program: why (the error it ended with, what its key may depend on). The result then holds only this reason, at its head; the prologue itself only with `--keep-protection` |
| `conversation` | with `unreached`, when there were any: the requests the prologue made (the mock host answers them, nothing is sent) and the messages it showed, in order; a text of more than 300 characters is cut and has its length behind it. They are at the head of the result as well |
| `problem` | only when something is wrong with the result as a whole: the time was up (`--timeout`), syntax the dialect chosen with `--dialect` does not have, statements around the protected script that are missing because its loader depends on them, a step of the clean-up, the simplification or the choice of names that was left out because of that or of an internal error, or with `--html` a page or a list of findings that could not be made |
| `removed` | what the clean-up removed or rewrote: code of the protector, statements without effect, and strings the author had encrypted himself, which are written as text: `[{ what, count, names?, gaps? }]`; `gaps`: functions that had a gap only in an arm that never runs |
| `verify` | only with `--verify`: `{ kind, verdict, differences }`; `kind` is `same`, `different` or `unknown` (nothing could be compared), `differences` holds the first 20 |
| `lines` | lines of the result |
| `ms` | milliseconds per phase and in `total` |
| `cpuMs`, `wallMs` | processor time of the worker thread, and time from start to end |

## As a library

```js
const { deobfuscate } = require('./lib/pipeline');
const { source, report } = deobfuscate('protected.lua', { dialect: 'luau' });
fs.writeFileSync('readable.lua', source, 'latin1'); // one character per byte
```

The first argument can also be a `Buffer` with the contents of the script.

Called like this, the loader of the script runs in your own process, with all its rights. And large scripts need a deep stack. `run()` of `lib/cli/worker.js` is made for both: it gives every script a restricted process of its own and a thread with a stack of 256 MB, and a script for which the memory is not enough does not end the others.

```js
const { run } = require('./lib/cli/worker');
const { source, report, error } = await run({ input: 'protected.lua', options: { dialect: 'luau' } }, 300); // seconds
```

The option `until` is a time limit: the moment (`Date.now()`) by which the result has to be there, as far as it has got. Without it only the evaluation has a limit, `budgetMs`, which is four minutes of processor time unless you say otherwise.
