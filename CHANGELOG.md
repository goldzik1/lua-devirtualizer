# Changes

## 0.2.0, 29 December 2026

### Security

- On Windows, a file whose name contains a command, such as `a b&calc&.lua`, ran that command when it was dropped onto `deob.cmd`, and a `node.exe` or `node.cmd` beside the script was started in place of Node.js. Neither happens any more. If you use 0.1.0, replace `deob.cmd`.

### New

- `--inspect` says where loaded code comes from, as far as the script tells: the address of a request, a file, an event, an asset of Roblox, or a text of the script itself. After several scripts the last lines say which of them load code that is not their own, and for which that cannot be told.
- `--inspect` finds more: addresses of Discord webhooks and Telegram bots, calls that change functions of somebody else, native code, code for the next server, addresses that a script puts together, and what is in the constant texts that a script loads as code.
- `--html` writes a page beside the result: the source with colours and line numbers, everything `--inspect` finds as notes at its line, and an outline of the functions. It is a single file and sends no requests.
- Protected scripts inside of other scripts are recovered as well, any number of levels deep: in the code of a protected script, in a text for `loadstring`, or in a file whose other code is not protected.
- `--timeout` no longer throws away what was found. When the time is up, everything recovered until then is written, the rest is marked as missing, and the report says so.
- `const` declarations of Luau.
- `example/` has a small script in all its stages: source, protected, recovered, and as a page.
- `dev/functions.js` compares a script with its original function by function. That includes handlers which never run in a mock host.

### Better

- Luau scripts that were made for another program than Roblox and do not come to an end there are read as well.
- v1 to v12: functions with more than 24 parameters, variables that a closure gets later, and scripts that were protected twice.
- The runtime, the evaluator and the mock hosts handle numbers beyond 53 bits, positions with a fraction, missing arguments and endless loops the way the real hosts do.
- With a folder as input, the line of a script says where in that folder it is, not only what its file is called.
- With `--inspect` no script in a folder is left out: directories such as `node_modules` and `.cache`, what links point to, and results of this tool are searched too.
- A folder that cannot be read, or a link that leads nowhere, no longer ends the run for the other scripts.

### Fixed

- In files that start a protected script from a text, `loadstring([[...]])()`, the program of scripts from v14.8 on was missing although the result said `ok`. Some of v1 to v12 had gaps there.
- A result could overwrite a script that was reached through a link or by its short name.
- `--verify` did not run scripts that are saved as UTF-16.
- `--inspect` did not see `socket.http.request(...)` when it was written without `require`.
- `deob.cmd` passes the exit code of the tool on.
- `--verify` found differences that do not exist in some scripts that contain a long text and use `loadstring`.
- `lines` in the report was one too high and left out the comments at the head of a result.
- A script that calls itself through `pcall` until the stack is full no longer ends with an internal error.
- When the output goes to a program that stops reading, such as `head`, the tool ends quietly and not with a stack trace.
- Files that macOS puts beside others (`._shop.lua`) are not taken for scripts.

## 0.1.0, 27 December 2026

First public version: `--inspect` and the recovery of the source, for scripts made with Luraph up to v15.2, for Roblox, FiveM, LuaJIT and plain Lua.
