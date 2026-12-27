# Contributing

Bug reports and changes are welcome. [DESIGN.md](DESIGN.md) explains how the tool works and has the rules for changes to the code.

## Scripts of other people

Do not post them here: no protected scripts, no recovered source, no links to either, in issues, pull requests or tests. They belong to their authors, and such posts will be deleted. The report of the tool (`--report`) is usually enough to find a mistake. A small script that you wrote yourself is even better.

Questions about how to get around a licence check, a key system or a ban will not be answered.

## Changes

1. Write a test that fails without your change. `test/vmgen` protects a source of your own, so tests need nothing from outside.
2. Run `npm test`. All files have to pass.
3. Say in the commit message what was wrong and why the change is right.

There are no dependencies, and it should stay like that. Say where a fact or an algorithm comes from if it is not yours, and check that its licence allows the use. Notices belong in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

With a pull request you agree that your change is published under the [licence](LICENSE) of this project, and that the maintainer may also license it under other terms.
