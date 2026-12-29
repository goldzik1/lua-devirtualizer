# One script in all its stages

| File | What it is |
|---|---|
| [daily.lua](daily.lua) | the source of a small FiveM script, written for this example |
| [daily.protected.lua](daily.protected.lua) | what a buyer would get: the same script behind a virtual machine. It was made with `test/vmgen`, which imitates Luraph v15 |
| [daily.readable.lua](daily.readable.lua) | what this tool makes of the protected file. It has never seen the source |
| [daily.readable.html](daily.readable.html) | the page that `--html` writes. GitHub shows only the code of it, so download it and open it in a browser |

`node dev/example.js` writes the last three files again.
