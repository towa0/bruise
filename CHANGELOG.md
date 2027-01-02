# Changelog

## 0.4.0 (2027-01-02)

Upgrading can produce new findings and exit code 1 on code that passed before.

### Upgrade note: fault entries in `bruise-baseline.json`

A fault finding you accepted with 0.3.x can be reported again:

- the old entry matches more than one call with that function name in that file. It hides none of them;
- the function name changed, because a call is now named after the function that contains it and not after a helper that runs it as a callback. The old entry matches nothing;
- the file later gains a second call under that name.

An old entry that matches exactly one call, counting only the calls the run discovered, keeps hiding it.

What to do: run `bruise run` and review what is reported. Only then run `bruise baseline`, because it accepts those findings. It writes the file as version 2, which bruise 0.3.x cannot read. It keeps an old entry it rewrote, marked `"rewritten": true`, which never hides anything again; a call it covered that the run did not reach is reported, with the old reason, when a later run reaches it, and `bruise baseline` accepts it with that reason. Remove old entries by hand once you no longer need their reasons.

### Fixed

- Removing a work folder that another process briefly holds is now retried instead of failing at once with EBUSY.
- When Stryker's initial test run errors, the reason now ends with the first line of the cause, such as the module that could not be found.
- A baseline entry no longer hides a new survivor in an identical statement elsewhere in the file.
- A fault finding is named after the function that contains the call, not after a helper that runs it as a callback. Some function names change; see the upgrade note.
- A fault baseline entry no longer hides a new call with the same function name and finding kind. An entry now names the statement around the call; an older entry that matches more than one call hides nothing, so review those findings BEFORE running `bruise baseline`.

### Changed

- The baseline file is version 2: a mutation entry also holds the `scope` of its statement, and a `count` when the scope holds identical copies. bruise 0.3.x exits 2 on it.
- A version 1 file is still read, but an entry for a statement that appears more than once in its file hides nothing. Review those findings BEFORE running `bruise baseline`, which accepts them, rewrites the file as version 2 and lists every finding that got an old reason.

## 0.3.1 (2026-12-29)

### Fixed

- A new file that no test imports is reported as `no-coverage` instead of making the run inconclusive, so the exit code for an untested new file changes from 2 to 1. No type checker runs on such a file, so a mutant that would be a compile error there (such as an emptied typed function body) is listed as `no-coverage`. A new file that only declares types no longer makes the run inconclusive.
- When the Vitest config finds no test file at all, the run still exits 2, and the reason now says so and suggests `--cwd`.

## 0.3.0 (2026-12-27)

Upgrading can produce new findings and exit code 1 on code that passed before.

### Added

- The `http-429` fault kind, at Prod and Shake, last in the run order: each call to the site gets `429 Too Many Requests` with `Retry-After: 1`. It reports `rate-limit-ignored` and `rate-limit-mishandled`. The JSON report's `schemaVersion` stays 1.

### Changed

- The text and terminal reports list `error-status-ignored` and `rate-limit-ignored` for the same call as one entry; `--all-findings` lists both. Counts, the JSON report and exit codes are unchanged.

## 0.2.1 (2026-12-26)

### Fixed

- With `--suggest`, the time spent now includes the suggestions. The header, the Summary box and the JSON `spentMs` used to leave them out. The text report lists a `suggestions` line under Phases, and the JSON `phases` has a `suggestions` entry.
- A group of survivors that a suggested test kills only in part is shown once, as "kills 2 of 4 mutants here", with the others listed under the test ("2 not killed: passes on mutant (likely equivalent)"). It no longer also appears under "Not suggested". The JSON suggestion lists `killedMutantIds`, `unkilledMutantIds` and `unkilled`.

### Changed

- Suggestions are faster. The functions of one source file are now proven together: one run of the candidate tests, one Stryker run to find which test kills which mutant and one to confirm the final file serve the whole file, where each function used to start Stryker twice. A test is still verified only after the final file passes twice on your code, type-checks and fails on every mutant it claims to kill. If the slice runs out while a file is being proven, the whole file is reported as not attempted, where before the functions finished earlier were kept.
- `homepage` in `package.json` points to the landing site.

## 0.2.0 (2026-12-18)

### Added

- `bruise run --suggest` proposes a Vitest test for surviving mutants. A test is shown only after its exact file has passed twice on your code, type-checked under your `tsconfig.json`, and failed on every mutant it claims to kill. `--show-suggestions` prints the test code in the text report. Verified tests are written to `.bruise/suggestions/`, with the path to copy each one to.
- Suggested tests follow the style of the existing test file nearest to the source: `it` or `test`, `describe` or not, quotes, semicolons, indentation, import extension and path aliases. When the tests use `describe`, each function gets a block named after it and the test names leave the function out.
- Test names say what the test checks, with the parameter names: `returns 6 when parkingMinutes is 75 and pricePerHour is 6`. One comment line above each test lists the mutants it kills.
- Suggestions can only pin what the code does now, so the report says so, and says which survivors could not get a suggestion and why (for example, the function calls `fetch` or takes a callback).
- A "Suggestions" line in the live progress line on a terminal. Piped output is unchanged.
- The JSON report gets `suggestions` and `suggestionSummary` when `--suggest` is used. `run --plan` shows the extra time suggestions need.

### Changed

- Survivors of one kind in one statement are listed as one finding, with the mutators and an example. `--all-findings` lists each one. The JSON report keeps every finding and adds `groupId` and `findingGroups`. Baseline entries, inline ignores, counts and exit codes still work per mutant.
- Stryker now runs in `.bruise-stryker/`, two folders below the project root where it expects to be. A package whose `tsconfig` extends a config outside its own folder, as in a monorepo, no longer fails its first test run. The folder is git-ignored and removed at the end of the run, after an error, and after a budget kill.

- Terminal colours use the colour depth of the output stream, never below the 16 ANSI colours. Truecolor and 256-colour terminals get the colours of the landing site. `BRUISE_COLOR=16` keeps the 16-colour set for light backgrounds.
- The README is now a landing page, and usage, options, verdicts and the JSON fields moved to `docs/reference.md`. There is a landing site for GitHub Pages.

- `CHANGELOG.md` is now part of the npm package.

### Fixed

- Escaped faults on Node 22 are no longer reported as handled. undici adds the project's `fetch` call as a stack frame, which was taken for the place the project raised the error. bruise now looks for the fault's own error first.

## 0.1.0 (2026-11-30)

First public release.

### Added

- `bruise run` checks the code you changed with two questions: would your tests notice if this code were wrong (mutation testing with Stryker), and would they notice if the network failed (fault injection for `fetch` calls).
- The mutation phase runs Stryker on the diff only. The fault phase makes each `fetch` in scope hang, refuse the connection, answer with an HTTP 500 or return malformed JSON, and judges by the error that failed the test.
- Presets `poke`, `prod` and `shake` that set the time budget and how much is checked, a seeded choice of what to run, and `run --plan` to see the cost first.
- A baseline file and inline ignores for known findings, and strict mode.
- Text and JSON reports with a schema version, handled fault sites listed with their evidence, a summary, colour, and progress on the terminal.
- Exit codes by findings, and a status that never says clean unless everything in scope was checked.
- Invalid mutants are left out of the coverage count once a valid mutant has run.
