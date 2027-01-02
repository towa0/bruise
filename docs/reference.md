# bruise reference

The full reference for [bruise](https://github.com/towa0/bruise#readme): every option, the presets, how a run picks and judges what it checks, the report formats and the exit codes.

- [Usage](#usage)
- [Plan](#plan)
- [Presets](#presets)
- [Seed](#seed)
- [Baseline and ignores](#baseline-and-ignores)
  - [Baseline file](#baseline-file)
  - [Inline ignores](#inline-ignores)
- [Verdicts](#verdicts)
- [Fault kinds](#fault-kinds)
- [Output](#output)
  - [JSON report fields, schema version 1](#json-report-fields-schema-version-1)
- [Terminal output](#terminal-output)
- [Run status](#run-status)
- [Exit codes](#exit-codes)

## Usage

```sh
npx bruise run --level poke
npx bruise run --level prod --base origin/develop --json > report.json
npx bruise run --level shake --strict --cwd packages/api
npx bruise baseline --level prod
npx bruise baseline --level prod --prune
```

| Option | Meaning |
| --- | --- |
| `--level poke\|prod\|shake` | The preset; required. |
| `--plan` | `run` only. Print what the run would do and run nothing; see [Plan](#plan). |
| `--prune` | `baseline` only. Remove baseline entries that match nothing in scope any more; see [Baseline and ignores](#baseline-and-ignores). |
| `--base <ref>` | The ref the branch is compared against, through its merge base with `HEAD`. Default `origin/main`. |
| `--json` | `run` only. Print the JSON report instead of text. |
| `--strict` | `run` only. Exit 2 whenever anything in scope was not checked. |
| `--all-findings` | `run` only. List every finding, each mutant of a group on its own, and every handled fault site in the text report; without it, the first 20 entries of findings and the first 10 handled sites are listed and the rest counted. `--json` always lists them all. |
| `--suggest` | `run` only. Propose tests for surviving mutants, each proven on your code and on the mutant; see [Suggested tests](#suggested-tests). |
| `--show-suggestions` | With `--suggest`. Print the code of the suggested tests in the text report. |
| `--verbose` | Pass on what the project's own tests print. It goes to stderr, so `--json` output stays clean. Without it, that output is discarded. |
| `--seed <n>` | An integer from 0 to 2147483647 that decides ties when a cap or the budget forces a choice; see [Seed](#seed). Without it, bruise picks one and prints it in the report. |
| `--cwd <dir>` | The project to check. Default the current directory. |
| `--color`, `--no-color` | `run` only. Force colour on, also when stdout is not a terminal, or turn it off; see [Terminal output](#terminal-output). |
| `--no-banner` | `run` only. Leave out the header line shown on an interactive terminal. |

Uncommitted and untracked files count as part of the branch. When only test files changed, the mutation phase mutates the source files those tests import, and only mutants that a changed test runs are reported. In that case the fault phase does not run.

Tooling and config files are kept out of scope and listed in the report as not checked: any `*.config.*` TypeScript file (`vitest.config.ts`, `vite.config.mts`, `eslint.config.ts`, `stryker.config.mts` and the like), `stryker.conf.*`, and `vitest.workspace.*` or `vite.workspace.*`.

## Plan

```sh
npx bruise run --plan --level prod
npx bruise run --plan --level shake --seed 7 --json > plan.json
```

`--plan` takes the same flags as a run, runs no mutant, no test and no fault, and writes nothing to the working tree. It prints:

- the files in scope, and every ignored file with its reason;
- the number of mutants each file would get. Stryker's own instrumenter generates them in memory, with the preset's mutators, and counts the ones that start on a scoped line. When a file cannot be instrumented, its count is shown as unavailable with the reason. Mutants in module-level code are counted apart, because Stryker decides which mutants are static only after a test run;
- the mutation batches in the order a run with the same seed would run them;
- the changed outgoing calls found in the source. A run finds call sites by running the tests, so calls made through a wrapper or a client library, in the changed file or another, are found only at run time and are missing here;
- the preset, its caps and the budget split;
- a time estimate, labelled as an estimate, with how it was derived. Every run records where its time went in `.bruise/timings.json`, inside bruise's git-ignored work directory, keeping the last 10 runs: Stryker's start and dry run per batch, the time per mutant, the call-site discovery run and the time per faulted run. The plan uses the most recent measurement of each and says which costs were measured. Without one, it assumes 10 s of Stryker start and dry run per batch, 0.5 s per mutant, a 10 s call-site discovery run, and, per call site up to the cap, the 2 s fault deadline plus 1 s per test, and labels the estimate "uncalibrated: first runs on a project often take several times longer". When a file's mutant count is unavailable, the plan uses the preset's guess of mutants per scoped line for that file instead. Each part is capped at its share of the budget.

The plan also says when a run would stop with a tool error, for example when no Vitest config is found or `bruise-baseline.json` cannot be read. The installed Vitest version is not checked, because that means loading it.

The exit code is 0 whenever the plan could be computed, and 2 when it could not: outside a git repository, a base ref that does not resolve, bad arguments. `--json` prints `"report": "plan"` with its own `"schemaVersion": 1`, versioned apart from the run report under the same rules: `status`, `exitCode`, `error`, `level`, `preset`, `seed`, `git`, `scope`, `vitestConfig`, `runWouldFail`, `mutation`, `faults`, `budget` and `estimate`, which carries `"isEstimate": true`, `calibrated` (whether every cost it used was measured on an earlier run) and its `derivation`.

## Presets

| | Poke | Prod | Shake |
| --- | --- | --- | --- |
| Budget | 2 min | 5 min | 10 min |
| Mutation share of the budget | 70% | 70% | 65% |
| Mutation scope | changed lines | changed lines and their enclosing functions | changed lines and their enclosing functions |
| Mutators | 6 | 11 | all 17 |
| Static mutants (module-level constants) | skipped | skipped | tested when at most 20 lines are in scope |
| Call sites faulted, at most | 3 | 8 | 20 |
| Tests run per call site, at most | 1 | 2 | 3 |
| Fault kinds, in run order | black hole | black hole, http-500, http-429 | black hole, http-500, malformed-json, connection refused, http-429 |

The mutation phase runs first. The fault phase gets whatever budget is left, including time the mutation phase did not use. A phase with nothing in scope gives its whole share to the other one. Call sites and mutation batches are ordered by a severity prior based on file and function names (payments, auth, storage and similar), so the most sensitive code is checked first when the budget is tight.

Each mutation batch runs Stryker with a concurrency of the smallest of the batch's mutant count, half the machine's cores and 4, at least 1, instead of Stryker's default of one process per core but one. Stryker starts that many test runners, and as many type checkers, and each start costs seconds, so for the few mutants a branch usually has, more processes only lengthen the start-up.

## Seed

When a cap or the budget forces bruise to choose, the seed decides between items of equal rank and nothing else:

- Call sites over the preset cap: sites are ranked by severity prior; among sites of equal prior, the seed decides which are faulted and which are skipped as over the cap.
- Tests per call site: the cheapest tests by their unfaulted duration come first; the seed only orders tests of equal duration.
- Files in a test-only run over the file cap: closest to a changed test first, then the most sensitive; the seed orders files of equal distance and prior.
- Mutation batches: files are ranked by severity prior; the seed orders files of equal prior, which decides which files a short budget leaves untested.

A more sensitive item is never dropped in favour of a less sensitive one. The same seed, diff and config give the same selection and order. Each choice depends on the seed and the items' identities only, not on the order discovery found them in. The order of mutants inside one Stryker batch is Stryker's own and is not seeded. Without `--seed`, bruise picks a seed at random and prints it in the report, so a run can be repeated with `--seed`.

## Baseline and ignores

Some findings are accepted on purpose: an equivalent mutant that no test can kill, or a survivor the team has decided to live with. They can be set aside without being hidden. An ignored finding never counts toward the exit code, and it is always reported: the text report says "N findings ignored (baseline: a, inline: b)" and `--json` lists each one under `ignored`, with `ignoredBy` and `ignoreReason`.

### Baseline file

`bruise baseline --level <name>` runs the same check as `bruise run` with the same flags, prints its report, and writes the current findings to `bruise-baseline.json` at the repository root. Commit that file; it is not under `.bruise/`. When the run is `inconclusive` or `error`, nothing is written and the command exits 2.

```json
{
  "version": 2,
  "entries": [
    {
      "source": "mutation",
      "file": "src/discount.ts",
      "mutator": "EqualityOperator",
      "replacement": "orderTotal > 120",
      "statement": "3f9c0d1e2a4b5c6d",
      "scope": "discountPercent",
      "reason": "equivalent: totals are whole multiples of 50"
    },
    { "source": "fault", "file": "src/telemetry.ts", "function": "trackEvent", "kind": "fire-and-forget", "reason": null }
  ]
}
```

- A mutation entry names the file from the repository root, the mutator, the replacement, and a hash of the innermost statement around the mutant. Before hashing, the statement is printed without comments, whitespace and trailing commas, so edits elsewhere in the file, moved lines and reformatting do not invalidate the entry. A change to the statement itself does.
- `scope` is the named path around that statement: classes, objects, methods, functions and namespaces, as in `PaymentClient.charge` or `api.card.charge`. A call with a callback is named by its callee and first literal argument, so `app.get('/a')` and `app.post('/a')` differ. Requoting or unquoting a name does not change it. It is empty for top-level code; blocks such as `if` are not part of it.
- `count` is the number of identical statements in that scope when the entry was written, and is only written above 1. The entry hides the finding while the scope holds no more than that many. When it holds more, every copy is reported, and the message says why.
- A fault entry names the file and the finding kind, and holds the `statement` hash, `scope` and `count` of the innermost statement around the call, by the same rules as a mutation entry. `function`, the function the call is made from (`null` for an anonymous function), is there for people to read and is not used for matching. Two calls in one statement share one entry. In `.vue` and `.svelte` files, whose source bruise does not parse here, an entry has no `statement` or `scope` and matches on file, function and kind.
- `reason` is optional; add one by hand. Running `bruise baseline` again keeps every entry and its reason, and adds the new findings.
- A file that is not valid JSON, has a version other than 1 or 2, or holds an entry bruise does not understand, such as an unknown field, is a tool error (exit 2) for `run` and for `baseline`. It is never skipped.

Known limits of mutation entries:

- Renaming a function, class, object or route brings its findings back once.
- Deleting an accepted copy of a statement and adding an identical one in the same scope stays hidden.

Upgrading from a version 1 file (written by bruise 0.3.x):

- It is still read. An entry for a statement that appears once in its file keeps working. An entry for a statement that appears more than once hides nothing, and the findings say so. The same holds for an entry without a `scope` in a version 2 file.
- Review those findings BEFORE running `bruise baseline`, because that command accepts them.
- `bruise baseline` rewrites the file as version 2, gives each entry it covers a `scope`, copies the old reason and lists every finding that got one. Entries for code outside the run stay without a `scope` until a run covers them.
- bruise 0.3.x cannot read a version 2 file and exits 2.

Fault entries without a `scope`, as written before 0.4.0:

- One that matches exactly one call keeps working. "Calls" are those the run discovered under that file and function name, so a call outside the run is not counted. One that matches more than one hides nothing; review those findings BEFORE running `bruise baseline`.
- `bruise baseline` adds an entry with a `scope` and the old reason for each call the old one matches that has a finding. It keeps the old entry and marks it `"rewritten": true`: from then on it hides nothing, also after `--prune` has removed the new entry, and it is never stale; remove it by hand. A finding it would have covered is reported with the old reason, and `bruise baseline` copies that reason.
- An old entry is not matched by a function name bruise used before 0.4.0. Such a finding is reported once more. `--prune` prints the file, function, kind and reason of every fault entry it removes.
- While an old entry of either kind still hides a finding, the text report says to run `bruise baseline`.

Entries that matched nothing are reported, never as an error:

- Stale: the entry no longer matches anything in scope. A mutation entry is stale when its file is gone, when its statement no longer exists in its scope (anywhere in the file, for an entry without one) in a file in scope, or when its mutant was killed in every copy of the statement the entry can stand for. While a run has not tested one of those copies, the entry is kept. An entry without a scope whose statement appears more than once is neither stale nor not evaluated as long as it appears. A fault entry is stale when its statement is gone from its scope, or when every discovered call in every copy was faulted with a conclusive verdict other than that finding (a skipped or inconclusive call keeps it); an old one, when its function's calls were faulted again and got another verdict. `bruise baseline --prune` removes stale entries, and nothing else.
- Not evaluated: the entry's statement is in scope, but its mutant was not tested or not generated at this level, so the run cannot tell. These are listed and kept.

An entry for code outside the scope is left alone.

### Inline ignores

```ts
// bruise-ignore: the cache key is never empty here, so this branch is equivalent
if (key.length === 0) {
```

A `// bruise-ignore: <reason>` comment on the line directly above a statement sets aside the findings inside that statement, nested statements included, for both mutants and fault call sites. The reason is required. A comment without one, `// bruise-ignore` or `// bruise-ignore:` with nothing after it, is not honoured: when the comment, or the line under it, is in scope, it is reported as an `invalid-ignore` finding at the comment, which counts toward the exit code like any other finding. When an inline comment and a baseline entry both match, the finding counts as ignored inline.

## Verdicts

Every finding has a severity from 0 to 100: a base score for its kind plus up to 25 points for a sensitive location. 70 and above is high, 50 to 69 medium, below 50 low. An `invalid-ignore` finding, an ignore comment without a reason, has base 50.

Mutation phase:

| Result | Meaning |
| --- | --- |
| `survived` (finding, base 55) | Tests ran the mutated code and still passed. |
| `no-coverage` (finding, base 45) | No test runs the mutated code. |
| killed or timed out | A test caught the mutant. Counted as checked. |
| compile or runtime error | The mutant could not run. Listed as invalid with whether it failed to compile or crashed the runner, and the first error line. Not a finding. When at least one valid mutant ran, invalid mutants are excluded from coverage rather than counted as a gap; when none did, they are a gap. |
| not tested, ignored | Listed as skipped, with the reason. |

Before any mutant runs, Stryker runs the tests related to the changed files with no mutant active. If any of them fails, no mutant is judged: the mutation phase is `inconclusive` with the reason "the target's own tests fail before any mutant runs", and its files are listed as not mutated.

Stryker's Vitest runner reports no coverage at all when no test executes any mutant of a batch, and Stryker then runs every test against each mutant, which would report them as survivors. bruise reports those mutants as `no-coverage` instead, unless one of the batch's mutants was killed, which would mean coverage collection itself failed.

## Fault kinds

A fault only hits the call site it targets, and only while a selected test body runs. The same call made from a hook, at import time, from another test or from another site reaches the real server. The fault phase runs one fault kind at a time, in the order the preset lists them: every selected site gets the black hole first, then the next kind. A short budget therefore drops the later kinds before it drops black hole coverage of any site. Each site gets one result per fault kind. The cap on call sites counts sites, not runs. A site over the cap, or one no passing test reaches, is listed once as not faulted; a site and kind the budget cut off is listed with its kind.

Black hole, for each call site:

| Result | Meaning |
| --- | --- |
| `hang-no-timeout` (finding, base 70) | The call has no timeout of its own; it waits as long as the runtime's transport defaults allow. |
| `abort-mishandled` (finding, base 65) | The call's own timeout or abort fired, and the abort error escaped: it is what failed the test, or it went unhandled. |
| `fire-and-forget` (finding, base 40) | The test passed while the request was still pending; nothing waits for it. |
| handled | The call's own timeout or abort fired and the abort error did not escape: the test passed, failed on its own check, for example on a fallback value, or failed on an error the code raised itself after catching the abort. The reason names which. Counted as checked. |
| inconclusive | No reliable verdict; listed with the reason. A call with a timeout of its own that did not fire within the fault deadline (2 s) is inconclusive, not a finding: "the code's own timeout (5000 ms) is longer than the fault window (2000 ms); not observed". So is code still working when the window ends, such as a retry loop whose attempts together outlast it: "the fault window (2000 ms) ended while the code was still working: 2 requests to the site were aborted by its own timeout and 1 was still held; not observed". So is a test that failed on an error that cannot be attributed. |

The black hole judges an aborted request the way the faults below judge theirs: by the error that failed the test. The abort error is the rejection the code's own signal produced, which is `signal.reason` (the `TimeoutError` of `AbortSignal.timeout` or the `AbortError` of `controller.abort()`), an `http` request's `AbortError` whose `cause` is that reason, or an error an aborted `http` request emitted that project code did not raise itself, such as `socket hang up`. An error the code passed to `request.destroy()` is its own. A test of the happy path fails whenever the timeout fires, so a function that catches the abort and throws a clear error, or returns a fallback, is handled; one that lets the `TimeoutError` reach the test is `abort-mishandled`.

The fault kinds below answer the call at once. A test that only checks the happy path fails under any of them, whatever the code did, so their verdicts follow what failed the test, not whether it failed, as the black hole's do for an aborted request. bruise keeps the error each fault raised: the refused connection's error, what `JSON.parse` threw on the faulted body, and for the black hole the abort error. When the test body throws, or an unhandled rejection or uncaught exception occurs, bruise follows the error and its `cause` chain, up to 5 levels:

- the fault's own error, reached before any error raised in project or test code, means the fault escaped. This covers `fetch`'s `TypeError: fetch failed` whose cause is the refusal: undici raised it, not the project.
- an error first raised in a project source file, judged by the first file frame of its stack, means the code dealt with the fault and raised its own error, as in `if (!res.ok) throw new Error(...)` or `throw new Error('bad payload', { cause })`. The report names where.
- an `AssertionError`, or an error raised in a test file, means the test failed on its own check, for example on the fallback value the code returned.
- anything else, such as Vitest's own test timeout, cannot be told apart and makes the site inconclusive, with the error.

A project-raised error and a failed check of the test's own are handled verdicts whose reason names the evidence; they are never findings.

Handled means the fault did not escape; it does not judge the fallback. A function that catches a refused connection or an aborted request and returns a wrong default value is handled here; whether that value is right is for the project's own tests, and for the mutation phase, to say. Every handled site is listed in the text report under Handled and in the JSON report under `coverage.faultSites`, with the evidence. When every test gave the same evidence, the reason is that test's; when they differ, it says what each test showed, as in `no test saw the abort error escape; "loads a rate" passed, "loads a rate with a default" failed its own check`.

HTTP 500: each call to the site gets a `500 Internal Server Error` response with the short body `Internal Server Error`. bruise watches the response the code receives: for `fetch`, reads of `ok`, `status` and `statusText`, and of the body through `json`, `text`, `arrayBuffer`, `blob`, `formData`, `bytes` or `body`; for `http`, reads of `statusCode` and `statusMessage`, and of the body through a `data` or `readable` listener, `pipe` or async iteration. Discarding the body with `resume()` does not count as reading it.

| Result | Meaning |
| --- | --- |
| `error-status-ignored` (finding, base 60) | The code read the body of the 500 response before it checked the status, so it treated the error as a success. |
| `error-status-mishandled` (finding, base 55) | The code parsed the body of the 500 response as JSON after reading the status, and the parse error escaped: it failed the test or went unhandled. |
| handled | The code checked the status, or did not use the response at all, and nothing from the 500 response escaped: the test passed, failed on its own check, or failed on an error the code raised itself, such as `throw new Error('request failed with 500')` after `if (!res.ok)`. The reason names which. |
| inconclusive | No call got the response, the response never reached the code, or the test failed on an error that cannot be attributed; listed with the reason. |

HTTP 429: each call to the site gets a `429 Too Many Requests` response with the header `Retry-After: 1` and the short body `Too Many Requests`. Every attempt gets it, so a retry is rate limited again. bruise watches the response as it does for HTTP 500.

| Result | Meaning |
| --- | --- |
| `rate-limit-ignored` (finding, base 60) | The code read the body of the 429 response before it checked the status, so it treated the error as a success. |
| `rate-limit-mishandled` (finding, base 55) | The code parsed the body of the 429 response as JSON after reading the status, and the parse error escaped: it failed the test or went unhandled. |
| handled | The code checked the status, or did not use the response at all, and nothing from the 429 response escaped. The reason names how the test ended. |
| inconclusive | No call got the response, the response never reached the code, or the test failed on an error that cannot be attributed, such as Vitest's own timeout while the code is still retrying; listed with the reason. |

Malformed JSON: each call to the site gets a `200` response with `content-type: application/json` and the body `{"bruise-malformed-json":`, which no JSON parser accepts. bruise counts a parse when `JSON.parse` is handed exactly that body, which covers `response.json()`, `JSON.parse(await response.text())` and an `http` body parsed by hand.

| Result | Meaning |
| --- | --- |
| `malformed-json-mishandled` (finding, base 50) | The code parsed the body and the parse error escaped: it is what failed the test, or it went unhandled. |
| handled | The code parsed the body and the parse error did not escape: the test passed, failed on its own check, or failed on an error the code raised itself after catching the parse error. The reason names which. |
| inconclusive | The code never parsed the body as JSON, so this kind does not apply to the site; no call got the body; or the test failed on an error that cannot be attributed. |

Connection refused: each call to the site fails as it does when nothing listens on the port. `fetch` rejects with `TypeError: fetch failed` whose cause is an `ECONNREFUSED` error, and an `http` request emits an `error` event with that code, errno and syscall. Each call is refused, so a retry is refused again, and the number of attempts is part of the reason.

| Result | Meaning |
| --- | --- |
| `refusal-mishandled` (finding, base 60) | The refused connection's error escaped: it is what failed the test, or it went unhandled; or the request had no error listener, so the error never reached the caller. |
| handled | The error reached the caller and did not escape: the test passed, failed on its own check, for example on a fallback value, or failed on an error the code raised itself. The reason names which. |
| inconclusive | No call was refused, or the test failed on an error that cannot be attributed; listed with the reason. |

A test that never reaches the site, a call that escapes the scoped fault, a test process that dies, and a test whose hook or setup fails before its body runs are inconclusive for every kind. The last one is reported as "the test failed before its body ran" with the first line of the error.

Fault phase budget: the black hole waits up to the fault deadline (2 s) per site; the other kinds answer at once, so a run costs the test itself plus Vitest's start. Before each run the remaining budget must cover the tests' unfaulted durations plus the deadline, for every kind, because a call that retries forever runs until it.

A call is in scope when any frame of its stack in the project's own source lies in the diff scope, not only the innermost one. A changed function that calls `fetch` through an unchanged client wrapper in another file therefore has the wrapper's call faulted. The site is still the innermost frame, the wrapper's own `fetch`, and the report names the changed functions that reach it: "reached from changed code: src/live/statuses.ts getStatuses". When the call itself is in changed code, that function is the site's own, and the text report leaves the line out. Only calls that pass through changed code count: a test that reaches the wrapper only from unchanged code is not picked for it, and in a faulted run the same wrapper called from unchanged code in the same test gets the real answer.

Several changed functions that share one wrapper share one site. It counts once against the call-site cap, is ordered by the seed like any other site, gets one run per fault kind from the budget, and a baseline entry or inline comment for it names the wrapper's file and function, where the finding is reported. Its tests are the cheapest ones, except that a test through a changed caller no picked test goes through comes before a cheaper test through a caller already covered. A changed caller that none of the picked tests goes through is listed on the finding as not faulted at this level.

When the changed code reaches no outgoing call at all in the tests related to it, the fault phase says so, under Coverage and as its reason, rather than reporting 0 call sites silently.

Call sites are found by running the tests, so a call no test makes would leave no trace. To close that gap, bruise also reads the changed code for direct calls to `fetch` (also as `globalThis.fetch`), `http.request`, `http.get`, `https.request` and `https.get`, under any import style. Each one the tests never reached is listed as not checked: "changed call to fetch at src/a.ts:12 is not reached by any test". Calls through a wrapper or a client library such as axios are not read from the source, whether the wrapper is in the changed file or another; they are found only at run time, and faulted when a test makes them through changed code.

## Suggested tests

```sh
npx bruise run --level prod --suggest
npx bruise run --level prod --suggest --show-suggestions
```

With `--suggest`, bruise proposes a Vitest test for surviving mutants and runs it before showing it. A test is shown as verified only when the exact bytes of the suggestion file pass twice on your code, type-check under your `tsconfig.json`, and fail on every mutant the test says it kills.

**A suggestion pins what the code does now.** The expected value comes from running your code, so if the code has a bug, the test asserts the bug. Check that each expected value is what you want.

**bruise runs your exported functions with inputs it generates.** It does so in a copy of the repository in the OS temp directory, with `fetch` and sockets blocked while it looks for inputs. The block and the refusals below are not a sandbox: do not use `--suggest` on code you would not run.

Each level adds a slice of time on top of its budget, and tries at most so many groups of survivors, most severe first. A group bruise refuses at once, for a reason listed below, costs no time and does not count toward the number:

| Level | Groups | Extra time |
| --- | --- | --- |
| poke | 1 | 1 min |
| prod | 3 | 2 min |
| shake | 10 | 4 min |

Suggestions are not a phase: they never change the status or the exit code. What the slice does not reach is reported as `not-attempted`; a test whose proof had finished stays verified.

Verified tests are written to `.bruise/suggestions/<source path>.bruise.suggestion.ts`, one file per source file, replaced on every run with `--suggest`. They are not named `.test.ts`, so your test run does not pick them up where they are. To apply one, copy it to the path the report gives after "copy to", which is next to your existing tests and ends in `.bruise.test.ts`; the imports are written for that path.

The test is written in the style of the existing test file nearest to the source file: one that imports it, else one in its folder, else one in the matching folder under a test root (`src/billing/tax.ts` and `test/billing/`). That file gives `it` or `test`, `describe` or not, quotes, semicolons, indentation, the import extension, path aliases and whether Vitest's globals are used, and the suggestion is written beside it. What that file does not show, and the whole style when no test is near, comes from what most of your tests do.

While the suggestions are made, the live progress line on stderr shows a "Suggestions" header with the extra time and a count of functions finished out of the functions to try. A run that is not on a terminal prints nothing extra.

A survivor gets a suggestion only when it is in an exported function whose parameters bruise can build: numbers, strings, booleans, `null` and `undefined`, unions of literals, enums, and arrays and plain objects of those, sync or async. Everything else is listed under "Not suggested" with its reason:

- where the mutant is: a function that is not exported (a function exported only through an index file counts as not exported), a method of a class or object, a function that needs `this`, module-level code, a generator, an overloaded function;
- a parameter: a function or callback, an unresolved generic, `any` or `unknown`, a rest parameter, a class instance, `Map` or `Set`, a recursive type, an enum the module does not export;
- what the code does, in the function or in project code it calls: `fetch` or `http`, the file system or a child process, reading `process.env`, writing module state, timers or the clock, randomness, the time zone or locale;
- what it returns: nothing, `NaN`, `Infinity`, `-0`, a bigint, a `Date`, a class instance, a function, a value that differs between two runs, or a throw for every input;
- the project: no `tsconfig.json`, a module that fails to load, several Vitest projects, or an import that resolves outside the copy.

A test that was tried and not proven is `rejected`: it passes on the mutant (no input found tells them apart), fails on your code, is flaky, has a type error, times out or errors.

## Output

The text report shows, in this order, the diff scope, a coverage summary, the findings most severe first, how many findings were ignored and by what, stale and not-evaluated baseline entries, everything that was skipped, every fault site that handled its fault, every invalid mutant grouped by its reason, everything inconclusive with its reason, test files that replace HTTP entry points, the phase outcomes, and a result line. It lists the first 20 findings and counts the rest, as in "68 more findings not shown; --all-findings or --json lists every finding"; `--all-findings` lists them all.

Mutation findings of one kind in one statement are listed as one entry, as in `src/pricing.ts:39:5 7 mutants survived here`, with the mutators and one example replacement. Survived and uncovered mutants are never put together. The entry takes the highest severity of its mutants, and its location is that of the example, which in a statement over several lines is a mutated place and not the start of the statement. The first 20 limit counts entries; the Coverage section, the summary and the result line still count mutants. `--all-findings` lists each mutant on its own. Grouping changes only how findings are shown: baseline entries, inline ignores and exit codes work per mutant.

A call that has both `error-status-ignored` and `rate-limit-ignored` is listed as one entry too, headed by the 500 finding, with the line `also rate-limit-ignored: the same under a 429 response`. The first 20 limit counts the pair as one, the summary and the result line count two, and `--all-findings` lists both. With one of them ignored by the baseline or a comment, the other is listed as usual. The JSON report, baseline entries, inline ignores and exit codes stay per finding.

The Handled section lists each call site and fault kind whose verdict was handled, one per line: location and function, fault kind, verdict and the evidence in a few words, as in `src/clients/profile.ts:7:26 in fetchProfile, http-500: status-checked, threw at src/clients/profile.ts:9`. The evidence is one of "test passed", "test failed its own check" or "threw at file:line" (project code raised its own error), for the black hole as for the other kinds. It lists the first 10 and counts the rest; `--all-findings` lists them all. On a terminal the lines are dim, with the verdict in green. Piped or redirected, it is plain text without colour; on a terminal it gets the layout described under [Terminal output](#terminal-output). Errors are shown by their first line only; the JSON report keeps the full error.

`--json` prints a report with `"schemaVersion": 1`. The version is raised on any change that removes, renames or retypes a field; new fields may appear without a version change, and so may new values of an enumerated field, such as the `invalid-ignore` finding kind. Top-level fields:

- `status` and `statusReason`: see [Run status](#run-status); the reason is set for `inconclusive` and `nothing-checkable`
- `exitCode`, `strict`, `error`
- `level`, `preset`, `budgetMs`, `spentMs` (with `--suggest`, including the time the suggestions used), `seed`
- `git`: base, merge base, head, and whether the tree had uncommitted changes
- `scope`: changed source and test files, ignored files with their reason, notes
- `phases`: one entry per phase, with its status, reason, the full error as `detail` when it failed, budget and time spent, and `timings`, where that time went: for mutation, Stryker's start and dry run (`strykerStartMs`, with the dry run's own test time as `dryRunNetMs`), and the time after it over the mutants run (`mutantsMs`, `mutantsRun`, `msPerMutant`); for faults, the discovery run (`discoveryMs`) and the faulted runs that finished (`faultRuns`, `faultRunsMs`, `msPerFaultRun`). The text report shows the same breakdown under Phases.
- `findings`: every finding that counts, with its severity and its mutation or fault detail; a mutation finding carries the `statement` hash a baseline entry would use. A fault finding's `fault` carries `kind`, `verdict`, `path`, the faulted `tests`, `reachedFrom`, the changed functions that put the faulted calls in scope as `"file function"` (the site's own function when the call itself changed, the changed callers when the site is an unchanged wrapper), and `notFaultedFrom`, changed callers that reach the site through none of the faulted tests
- `findingGroups`: the mutation findings grouped by statement and kind, most severe first, a group of one included: `id`, `file`, `line` and `column` of the example mutant, `kind`, `severity`, `count`, `mutators`, `example`, and `range`, the span that covers every mutated place in the group. Each finding in `findings` names its group in `groupId`, which is `null` for a fault finding, an `invalid-ignore` finding and every ignored one
- `ignored`: every finding the baseline or an inline comment set aside, with `ignoredBy` (`baseline` or `inline`) and `ignoreReason`
- `baseline`: whether `bruise-baseline.json` exists, its number of entries, and its `stale` and `notEvaluated` entries; `null` when the run stopped before reading it
- `coverage`: `checked` counts, plus `invalid`, `invalidExcluded` (`true` when at least one valid mutant ran, so the invalid mutants are listed but do not make the run `partial`), `skipped`, `inconclusive` and `conflicts`, each item with its reason; `faultSites`: every faulted call site and fault kind that got a verdict, by location, with `file`, `line`, `column`, `functionName`, `faultKind`, `verdict`, `outcome` (`handled`, which means the fault did not escape and does not judge the fallback, or `finding`, ignored findings included), `findingKind` (`null` when handled), the full `reason`, `summary` (the evidence in a few words, as in the text report), `path`, the faulted `tests` and `reachedFrom`, the changed functions that put the site in scope as `"file function"`, as for a finding; inconclusive sites are under `inconclusive` instead; and `notTested`: per file, the mutants that were generated but not tested before the budget ran out (`mutants` is `null` for a file whose mutants were never planned); each of those mutants is also in `skipped`

Every duration is in whole milliseconds. Nothing in scope is dropped silently: whatever was not checked appears under `coverage` and in the text report.

### JSON report fields, schema version 1

Every field below is present in every report, except those marked "with `--suggest`"; `| null` marks the ones that can be `null`. From here on the schema only grows: fields are added, never removed, renamed or retyped, without raising `schemaVersion`.

```
schemaVersion: 1
status: "completed" | "partial" | "inconclusive" | "nothing-checkable" | "nothing-in-scope" | "error"
statusReason: string | null
exitCode: number
strict: boolean
error: string | null
level: "poke" | "prod" | "shake"
preset: { name, budgetMs, mutationShare }
budgetMs: number
spentMs: number
seed: number
git: { base, mergeBase, head, dirty } | null
scope: {
  mode: "diff" | "test-only"
  changedSourceFiles: string[]
  changedTestFiles: string[]
  boundaryFiles: string[]
  ignoredFiles: { file, reason }[]
  notes: { file, line, message }[]
} | null
phases: {
  name: "mutation" | "faults" | "suggestions"   (suggestions only with --suggest)
  status, statusReason, detail, budgetMs, spentMs
  timings: (mutation) { batchesStarted, strykerStartMs, dryRunNetMs, mutantsMs, mutantsRun, msPerMutant }
         | (faults) { discoveryMs, faultRuns, faultRunsMs, msPerFaultRun }
         | null
}[]
findings: Finding[]
findingGroups: {
  id, file, line, column, kind: "survived" | "no-coverage"
  severity: { score, level, base, prior }
  count, mutators: string[], example
  range: { startLine, startColumn, endLine, endColumn }
}[]
ignored: (Finding & { ignoredBy: "baseline" | "inline", ignoreReason: string | null })[]
baseline: {
  file, present, entries
  stale: BaselineEntry[]
  notEvaluated: BaselineEntry[]
} | null
coverage: {
  checked: { mutants, invalidMutants, callSites }
  invalid: Item[]
  invalidExcluded: boolean
  notTested: { file, mutants: number | null }[]
  skipped: Item[]
  inconclusive: Item[]
  conflicts: { testFile, patched: string[] }[]
  faultSites: {
    file, line, column, functionName: string | null
    faultKind, verdict, outcome: "handled" | "finding", findingKind: string | null
    reason, summary, path: "fetch" | "http", tests: string[], reachedFrom: string[]
  }[]
}
suggestions: {                  (with --suggest)
  groupId: string
  status: "verified" | "rejected" | "refused" | "not-attempted"
  mutantIds: string[]
  killedMutantIds: string[]
  unkilledMutantIds: string[]
  unkilled: { mutantIds: string[], status, reason, detail }[]
  file: string
  testName: string | null
  path: string | null
  applyTo: string | null
  reason: string | null
  detail: string | null
}[]
suggestionSummary: {            (with --suggest)
  verified, rejected, refused, notAttempted, budgetMs, spentMs
}

Finding: {
  id: string                    (with --suggest, in findings only)
  source: "mutation" | "fault"
  kind, file, line, column, functionName: string | null, message, groupId: string | null
  severity: { score, level: "high" | "medium" | "low", base, prior }
  mutation: { mutatorName, replacement, status, endLine, endColumn, coveredBy: string[], statement: string | null } | null
  fault: { kind, verdict, path: "fetch" | "http", tests: string[], reachedFrom: string[], notFaultedFrom: string[] } | null
}
Item: { source, file, line: number | null, reason, faultKind: string | null }
BaselineEntry:
  { source: "mutation", file, mutator, replacement, statement, reason: string | null }  // no scope or count in the report
  | { source: "fault", file, function: string | null, kind, reason: string | null }
```

`reachedFrom`, on a fault finding and on a fault site, lists the changed functions that put the site in scope, each as `"file function"`: the site's own function when the call itself changed, or the changed callers a wrapper outside the diff was reached through.

With `--suggest`, `suggestions` has one entry per finding group, status, reason and test; see [Suggested tests](#suggested-tests):

- `groupId`: the finding group, as in `findingGroups[].id`. Only groups of survivors appear.
- `status`: `verified` (proven), `rejected` (tried, not proven), `refused` (not tried, bruise cannot suggest for this code), `not-attempted` (over the level's group limit, or the time ran out).
- `mutantIds`: the `findings[].id` of each mutant the entry speaks for. An id is stable for the same code.
- `file`: the source file.
- `testName`, `path`, `applyTo`: the test's name, the suggestion file, and where to copy it; `null` unless verified. When the repository's tests use `describe`, each function's tests sit in a `describe` named after it and the name leaves the function out (`returns 6 when parkingMinutes is 75 and pricePerHour is 6`).
- `reason`: why it is not verified, as the text report shows it; `null` when verified.
- `detail`: what was seen, such as the compiler's message; `null` when there is no more to say.

A group with a verified test is one entry, even when the test kills only some of its mutants. For a verified entry:

- `mutantIds` and `killedMutantIds`: the mutants the test kills.
- `unkilledMutantIds` and `unkilled`: the other mutants of the group, which the test leaves alone, each set with its `status`, `reason` and `detail`. A mutant that no input tells apart from the original is `rejected` with `passes on mutant`, which usually means it is equivalent. They are not entries of their own.

For an entry that is not verified, `killedMutantIds` and `unkilled` are empty and `unkilledMutantIds` equals `mutantIds`. The text report says "kills 2 of 4 mutants here" and lists the rest under the test; "Not suggested" counts only groups with no verified test.

`suggestionSummary` counts the entries of each status (`verified`, `rejected`, `refused`, `notAttempted`), and gives `budgetMs`, the slice, and `spentMs`, the time used of it. The slice is not part of the report's `budgetMs`, which stays the run's own; the report's `spentMs` includes the time the suggestions used. `phases` has a `suggestions` entry for the slice, with its status (`completed`, or `budget-exhausted` when the time ran out first), `budgetMs` and `spentMs`. It does not change the run's status.

The plan's JSON, with `--suggest`, has `suggestions`: `budgetMs` (the upper bound), `maxGroups`, `estimateMs`, `msPerGroup` and `calibrated`.

## Terminal output

When stdout or stderr is not a terminal, as in CI logs, pipes and redirects, bruise writes exactly the plain report above and nothing else. On a terminal it adds, in ASCII only:

- a header line on stderr: `bruise 0.1.0  find the soft spots in your tests`, with the name and version in bold brand colour and the tagline dim. It is left out with `--json`, `--no-banner` and when `CI` is set; under `NO_COLOR` it is the same line without colour.
- live progress on stderr while a run works, redrawn in place on one line: a header per phase with its budget, a spinner, a bar of mutants tested out of the total or faulted runs out of the planned ones, the time spent against the phase budget, and the file being worked on. Before the first result it says what it waits for, such as Stryker's start and dry run. On a narrow terminal it drops the file, then the bar, then the time, so the line never wraps; it redraws on resize. The cursor is hidden while it runs and shown again when the run ends, fails, is interrupted with Ctrl-C or is terminated. `--verbose` turns the progress off, because the project's own test output would land in the middle of the line.
- in the report on stdout: section titles in bold brand colour; each finding on a line of its own that starts with `path:line:col`, which many terminals make clickable, with its reason indented under it; the severity label coloured by level; and, at the end, a summary box with mutants killed, survived, invalid (followed by `(excluded)` when they are not a gap) and not tested, the handled, finding and inconclusive results of each fault kind, and the time spent against the budget, followed by the Result line with its exit code. The box is left out on a terminal too narrow for it.

Colour: `--color` colours the report even when stdout is not a terminal, and then uses the terminal layout; `--no-color` turns colour off, and the two cannot be combined. Without either flag, `FORCE_COLOR` (any value but `0` or `false`) forces colour, `NO_COLOR` or `TERM=dumb` turns it off, and otherwise only a terminal gets colour. The terminal layout without colour, under `NO_COLOR` for example, is the same text. `--json` output never changes.

Colour depth: once colour is on, its depth follows the stream it is written to. A `FORCE_COLOR` level decides it first: `1` for the 16 ANSI colours, `2` for 256 colours, `3` for truecolor. Otherwise a terminal gets the depth Node reports for it (`getColorDepth`), at least the 16 colours, and a stream that is not a terminal, coloured by `--color` or a `FORCE_COLOR` without a level, gets the 16 colours. stdout and stderr are judged each on their own. Truecolor and 256 colours show the palette below; the 16 colours leave the exact shade to the terminal's theme.

`BRUISE_COLOR=16` keeps the 16-colour roles whatever the terminal supports, for a light terminal background where the palette's light shades lack contrast. It never turns colour on by itself.

Colour never carries meaning alone: severity labels such as `[medium 55]`, statuses and counts are always in the text.

| Role | Truecolor | 256 colours | 16 colours | Used for |
| --- | --- | --- | --- | --- |
| brand | `#B49FFD` | 147 | magenta | survived mutants, finding counts, a Result line with findings |
| title | `#B49FFD`, bold | 147, bold | bold magenta | the name in the header, section titles |
| severity high | `#B49FFD`, bold | 147, bold | bold magenta | `[high ...]`, score 70 or more |
| severity medium | `#60A5FA` | 75 | blue | `[medium ...]`, score 50 to 69 |
| severity low | `#FACC15` | 220 | yellow | `[low ...]`, score below 50 |
| good | `#84CC16` | 112 | green | killed, handled, the verdict of a handled fault site, completed, a clean Result line |
| warning | `#FACC15` | 220 | yellow | partial, not tested, excluded, inconclusive, budget-exhausted |
| error | `#F87171` | 203 | red | exit 2, a tool error, a failed phase |
| secondary | `#9CA3AF` | 248 | dim | the tagline, finding reasons, handled fault sites, the summary box border, the progress bar track |
| progress | `#B49FFD` | 147 | magenta | the spinner and the progress bar fill |

The 256-colour value is the nearest entry of the 6x6x6 colour cube or the grayscale ramp. The Result line is bold in its outcome's colour, with "coverage complete" in green and "coverage partial" in yellow. Palette for the website and other material:

| Name | Hex |
| --- | --- |
| brand violet | `#8B5CF6` |
| brand violet on dark, for text | `#B49FFD` |
| deep plum | `#6D28D9` |
| bruise blue | `#60A5FA` |
| healing green | `#84CC16` |
| healing yellow | `#FACC15` |
| error red | `#F87171` |
| dim grey | `#9CA3AF` |

## Files bruise writes

bruise writes only to two folders at the target root, and both are removed or git-ignored so that `git status` and the diff scope never see them. With `--suggest` it also copies the repository to the OS temp directory, without `node_modules` (linked instead), `.git` or build output, and deletes the copy when the run ends.

- `.bruise/` holds the timings, the fault runs' scratch files, Stryker's empty config and, with `--suggest`, the suggestion files. It contains a `.gitignore` with `*` and stays between runs.
- `.bruise-stryker/` holds Stryker's sandbox copy of the project during a mutation run. It sits one folder below the target root because Stryker rewrites a tsconfig's relative `extends` and `references` on the assumption that its sandbox is two folders deep, as in `.bruise-stryker/sandbox-x`; a deeper folder breaks a package that extends a config outside its own folder, as in a monorepo. The folder has a `.gitignore` with `*` and an `owner` file naming the bruise process. It is removed when the run ends, whether it finishes, is stopped by the budget or fails. A folder left by a crashed run is removed at the next start unless its owner process is still running; in that case the new run stops with an error naming it. A folder of that name that bruise did not create is never deleted.

While a run is going, `.bruise-stryker/` holds copies of the project's test files. TypeScript ignores it, because `tsc` skips folders that start with a dot. Vitest's default `include` and ESLint's default file search do not: a Vitest or ESLint run of the target during a bruise run finds the copies unless its config excludes the folder:

```ts
// vitest.config.ts
test: { exclude: [...configDefaults.exclude, '.bruise-stryker/**'] }
```

```js
// eslint.config.js
export default [{ ignores: ['.bruise-stryker/'] }];
```

## Run status

| Status | Meaning | Exit code |
| --- | --- | --- |
| `completed` | Everything in scope was checked, apart from invalid mutants excluded because at least one valid mutant ran. The only status the text report calls clean. The Result line then says "coverage complete" and notes the excluded invalid mutants, as in "3 invalid mutants excluded". | 0, or 1 with findings |
| `partial` | Something in scope was not checked, but the run checked something else. The report lists every gap. | 0 or 1 by findings; 2 with `--strict` |
| `inconclusive` | A phase failed, or nothing in scope could be checked, for example when every mutant was invalid ("no mutant in scope could run"). | 2 |
| `nothing-checkable` | Source was in scope, but the change produces no mutant at this level and makes no outgoing call, as with a change to types or comments. | 0; 2 with `--strict` |
| `nothing-in-scope` | The branch changed no TypeScript source or test file. | 0 |
| `error` | The run could not be carried out: not a git repository, missing base ref, no Vitest config, an unsupported Vitest, bad arguments. | 2 |

Gaps that make a run partial include call sites over the preset cap, a budget that ran out after some results, a test file that replaces `fetch`, a call site with no verdict, invalid mutants when no valid mutant ran, and a changed call that no test reaches. Invalid mutants alongside at least one valid mutant are not a gap: they are still listed with their reason, and the summary counts them as excluded.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | No findings, and the run is `completed`, `partial`, `nothing-checkable` or `nothing-in-scope`. Ignored findings do not count. |
| 1 | At least one finding that is not ignored, and the run is `completed` or `partial`. |
| 2 | The run is `inconclusive` or `error`; with `--strict`, also `partial` or `nothing-checkable`. |
