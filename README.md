<p align="center">
  <img src="https://raw.githubusercontent.com/towa0/bruise/main/docs/assets/banner.svg" alt="bruise: find the soft spots in your tests" width="900">
</p>

<p align="center">Checks the code a branch changed in a TypeScript project tested with Vitest.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/bruise"><img alt="npm version" src="https://img.shields.io/npm/v/bruise?color=8B5CF6&labelColor=0B0713"></a>
  <a href="https://github.com/towa0/bruise/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/towa0/bruise/ci.yml?branch=main&label=CI&labelColor=0B0713"></a>
  <a href="https://github.com/towa0/bruise/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-60A5FA?labelColor=0B0713"></a>
  <img alt="Node.js ^22.12.0 || ^24.0.0" src="https://img.shields.io/badge/node-%5E22.12.0%20%7C%7C%20%5E24.0.0-84CC16?labelColor=0B0713">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/towa0/bruise/main/docs/assets/output.png" alt="A bruise report in a terminal: findings by severity with survivors grouped by statement, a verified suggested test, the survivors it could not suggest for, handled fault sites and a summary" width="900">
</p>

```sh
npm install --save-dev bruise
npx bruise run --level poke
```

## The two questions

| Do the tests catch bugs in the changed code? | Does the changed code survive a dependency that fails? |
| --- | --- |
| It mutates the changed lines with Stryker and reports the mutants the tests let through. | It faults the outgoing `fetch`, `http` and `https` calls the changed code makes, one fault kind at a time, and reports calls that hang, mishandle the failure or are never awaited. The fault kinds are a server that never answers (the black hole), a 500 response, a 200 response whose JSON body is malformed, a refused connection, and a 429 response with `Retry-After`; see [Fault kinds](https://github.com/towa0/bruise/blob/main/docs/reference.md#fault-kinds). |

## Only what you changed

It runs within a fixed time budget and reports only what the diff touched. The diff is taken against the base ref, `--base`, through its merge base with `HEAD`; the default is `origin/main`. Uncommitted and untracked files count as part of the branch.

| | Poke | Prod | Shake |
| --- | --- | --- | --- |
| Budget | 2 min | 5 min | 10 min |
| Fault kinds, in run order | black hole | black hole, http-500, http-429 | black hole, http-500, malformed-json, connection refused, http-429 |

Mutants that survived in one statement are listed as one finding, with the mutators and an example; `--all-findings` lists each, and `--json` always does.

Caps, mutators and how the budget is split are in [Presets](https://github.com/towa0/bruise/blob/main/docs/reference.md#presets). To see what a run would do before running it:

```sh
npx bruise run --plan --level prod
```

## Suggested tests

```sh
npx bruise run --level prod --suggest --show-suggestions
```

For a surviving mutant, `--suggest` writes a Vitest test and proves it before showing it: the exact file passes twice on your code, type-checks under your `tsconfig.json`, and fails on the mutant. The test follows the style of the test file nearest to the source. `--show-suggestions` prints the code; the files are under `.bruise/suggestions/`, with the path to copy each one to, and bruise never edits your source or tests.

**A suggestion pins what the code does now.** The expected value is what your code returned, so if the code has a bug, the test asserts the bug. Check that the expected value is what you want.

Each level adds time on top of its budget, and tries at most so many groups of survivors. Suggestions never change the run status or the exit code.

| | Poke | Prod | Shake |
| --- | --- | --- | --- |
| Extra time for suggestions | 1 min | 2 min | 4 min |
| Groups of survivors tried, at most | 1 | 3 | 10 |

A survivor gets no suggestion when it is not in an exported function, when the function takes a callback or a class instance, when it calls `fetch`, the file system, the clock or randomness, or when it returns a value that differs between runs. It is listed under "Not suggested" with its reason, and a test that was tried and not proven is listed as rejected. To find inputs, bruise runs your exported functions with generated arguments in a copy of the repository in the OS temp directory, with `fetch` and sockets blocked. That is not a sandbox: do not use `--suggest` on code you would not run. The full list is in [Suggested tests](https://github.com/towa0/bruise/blob/main/docs/reference.md#suggested-tests).

## Requirements

- Node.js 22.12 or later on the 22 line, or Node.js 24. These are the versions CI runs; other lines are not supported.
- Vitest 4.1 or later, below 6, with a `vitest.config.*` or `vite.config.*` at the project root, in the `node` or `jsdom` environment.
- TypeScript projects only.
- git, with the base ref available locally (for example `origin/main` after a fetch).

See [Soft spots we know about](#soft-spots-we-know-about) for what bruise does not cover.

## CI use

```sh
npx bruise run --level prod --base origin/develop --json > report.json
npx bruise run --level shake --strict --cwd packages/api
```

| Code | Meaning |
| --- | --- |
| 0 | No findings, and the run is `completed`, `partial`, `nothing-checkable` or `nothing-in-scope`. Ignored findings do not count. |
| 1 | At least one finding that is not ignored, and the run is `completed` or `partial`. |
| 2 | The run is `inconclusive` or `error`; with `--strict`, also `partial` or `nothing-checkable`. |

- `--strict`: exit 2 whenever anything in scope was not checked.
- `--suggest`: adds the time slice above to the run. With `--json`, the report gets `suggestions` and `suggestionSummary`; each entry's status is `verified`, `rejected`, `refused` or `not-attempted`.
- Monorepos: a package whose `tsconfig.json` extends a shared one outside its folder works with `--cwd`.
- `--json` prints a report with `"schemaVersion": 1`. The version is raised on any change that removes, renames or retypes a field; new fields may appear without a version change. See [JSON report fields](https://github.com/towa0/bruise/blob/main/docs/reference.md#json-report-fields-schema-version-1).
- Baseline: `bruise baseline --level <name>` runs the same check as `bruise run` with the same flags, prints its report, and writes the current findings to `bruise-baseline.json` at the repository root. Commit that file; it is not under `.bruise/`. An ignored finding never counts toward the exit code, and it is always reported. See [Baseline and ignores](https://github.com/towa0/bruise/blob/main/docs/reference.md#baseline-and-ignores).
- Inline ignores: a `// bruise-ignore: <reason>` comment on the line directly above a statement sets aside the findings inside that statement, nested statements included, for both mutants and fault call sites. The reason is required.
- Plan: `--plan` takes the same flags as a run, runs no mutant, no test and no fault, and writes nothing to the working tree. See [Plan](https://github.com/towa0/bruise/blob/main/docs/reference.md#plan).

## Soft spots we know about

- Vitest only: Jest, Mocha, node:test and other runners are not supported.
- TypeScript projects only.
- Only global `fetch` and the `node:http` and `node:https` request functions are faulted, including when a library calls them. Other transports, for example `undici.request`, raw `net` sockets or WebSockets, are not seen.
- A fake injected in place of the HTTP client, such as a stub passed into a function or a test double for the client module, makes no real call, so there is no call site to fault.
- Tests that assert only happy-path values fail under every fault, whatever the code did. bruise then judges by the error that failed the test, so it can tell a fault that escaped from one the code dealt with, but it cannot tell whether the code's fallback is right; that is for the project's own tests.
- Under the `happy-dom` environment the fault phase is inconclusive: happy-dom replaces `fetch` and `Request` with its own, which bruise cannot fault yet. Custom environments that replace them are reported as a patch.
- The verdicts of the faults that answer at once, and of the black hole for an aborted request, judge the error that failed the test, and handled means only that the fault did not escape: a wrong fallback value is still handled.
- A test that catches the fault's error itself, for example with `expect(...).rejects`, and then fails its own assertion counts as the test's own check, so the site is handled even though the fault reached the test.
- Code that catches the fault's error and throws the same object again counts as letting it escape, so the site is a finding even if the code logged or otherwise dealt with it first.
- Under `malformed-json`, a parse is seen through the global `JSON.parse`. A parser that does not go through it, such as a streaming JSON library, leaves the site inconclusive.
- Under `http-500` and `http-429`, a status read counts once it happens; a body read before it makes the finding even when the status is checked later. A body read with `read()` alone, without a `readable` listener, is not seen. What the code does with the response after its test body ended is not seen.
- A test file that replaces `fetch` or the `http` entry points itself, for example with a mock library, prevents faulting for the calls made under it. It is reported as a conflict.
- Concurrent tests that reach the same call site are inconclusive, because a held request cannot be attributed to one of them.
- The first call made after the fault deadline has released a test is inconclusive.
- Calls made at import time or from hooks are never faulted. Their sites are reported as inconclusive.
- A call reached through a wrapper is in scope only when a frame of changed code is on its stack trace, awaiting callers included. A changed function that only schedules the call, for example from a timer or an event handler that runs later, leaves no frame there, so the call is not faulted.
- The plan's static scan finds direct calls only. A changed call to a wrapper does not show up in the plan, and a changed call to a wrapper that no test reaches is not listed as not checked.
- The seed orders mutation batches but not the mutants inside a batch, whose order is Stryker's.
- The Stryker type checker uses bruise's own TypeScript 6, also for projects on TypeScript 7. The checker's version check tests that copy, not the project's. A project that does not type-check under it is mutated without the checker.
- A mutant on a type guard, such as `typeof value !== 'string'`, usually fails to compile once mutated, so a change made only of such lines can end with no mutant checked. Those mutants are listed as invalid with the compiler's first error, and such a run is `inconclusive`.
- A failing test is only noticed when it is related to the changed files, because Stryker runs only those tests. A failing test elsewhere in the suite does not stop the mutation phase, and no mutant is judged against it.
- Under `--cwd`, relative imports that leave that folder cannot be mutated: Stryker copies only that folder, so the initial test run fails and the reason names the import.
- Projects with a custom Vitest runner are not tested.
- When deciding whether to test static mutants at Shake, the test baseline is not known yet, so only the 20-line limit applies.
- A baseline entry hashes the innermost statement, so for a mutant in an `if` condition, any change to the `if` statement, its body included, invalidates the entry. Two identical mutants in one statement share one entry. Renaming a function or route brings its findings back once, and replacing an accepted copy of a statement with an identical one in the same function stays hidden.
- A fault baseline entry hashes the statement around the call, so two calls in one statement share one entry, and changing the statement brings the finding back. It only becomes stale when its statement is gone or every call in it is faulted again with a conclusive verdict; an entry for a call that no test reaches any more stays until it is removed by hand. In `.vue` and `.svelte` files it still matches by function name.
- A fault entry written before 0.4.0 keeps working while it matches exactly one call, counting only the calls the run discovered. `bruise baseline` adds an entry for the single call and leaves the old one, marked `"rewritten": true` so that it never hides anything again, in the file until you remove it by hand.

## Reference

[docs/reference.md](https://github.com/towa0/bruise/blob/main/docs/reference.md) has the rest:

- [Usage and every option](https://github.com/towa0/bruise/blob/main/docs/reference.md#usage)
- [Plan](https://github.com/towa0/bruise/blob/main/docs/reference.md#plan) and [Presets](https://github.com/towa0/bruise/blob/main/docs/reference.md#presets)
- [Suggested tests](https://github.com/towa0/bruise/blob/main/docs/reference.md#suggested-tests)
- [Seed](https://github.com/towa0/bruise/blob/main/docs/reference.md#seed)
- [Baseline and ignores](https://github.com/towa0/bruise/blob/main/docs/reference.md#baseline-and-ignores)
- [Verdicts](https://github.com/towa0/bruise/blob/main/docs/reference.md#verdicts) and [Fault kinds](https://github.com/towa0/bruise/blob/main/docs/reference.md#fault-kinds)
- [Output](https://github.com/towa0/bruise/blob/main/docs/reference.md#output), with the [JSON report fields](https://github.com/towa0/bruise/blob/main/docs/reference.md#json-report-fields-schema-version-1)
- [Terminal output](https://github.com/towa0/bruise/blob/main/docs/reference.md#terminal-output), with the colour roles and the palette
- [Run status](https://github.com/towa0/bruise/blob/main/docs/reference.md#run-status) and [Exit codes](https://github.com/towa0/bruise/blob/main/docs/reference.md#exit-codes)

## License

[MIT](https://github.com/towa0/bruise/blob/main/LICENSE)
