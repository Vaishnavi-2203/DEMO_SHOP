---
inclusion: fileMatch
fileMatchPattern: ["**/*.spec.ts", "**/*.page.ts", "**/pages/**/*.ts", "**/fixtures/**/*.ts"]
---

# Playwright conventions for generated suites (binding)

These apply when writing or changing a generated test suite or page object
— the writer and the runner both carry this file. The target repo's own
source wins over this file for *structure and idiom*; the sections marked
"overrides the exemplar" win over the repo's code for *what a test records
and asserts*. Treat a README as out of date until the code agrees with it.

## Locators live in page objects, never in specs

A selector string in a `.spec.ts` is a review failure. Specs call
business-named page-object methods (`submitPayment()`, not
`clickButton3()`); page objects own the locators as `private readonly`
fields. Strategy, in order: `getByRole` > `getByLabel` > `getByPlaceholder`
> a stable application id (`#accountNumber`, `[data-testid=…]`) > a
text-anchored CSS selector. **XPath is banned**, and so is any
generated/volatile id (`ext-gen-1234`, hash-suffixed classes). Every emitted
selector was reused from the repo, taken from the KB with a provenance
date, or verified unique live this run — or it is a
`// TODO-LOCATOR-NOT-VERIFIED` with a `// BLOCKED:` at the affected step.

## Banned

`page.waitForTimeout(...)` and bare `setTimeout` (wait for a condition);
`networkidle`; `force: true` (flags a wrong locator or state); `test.skip`
left in emitted output; bare `page.$` / `page.$$`. Use web-first assertions
(`expect(locator).toBeVisible()` auto-waits) and the repo's polling helpers
for slow state. Menus/flyouts: encode the human sequence (pin, hover, click
the visible leaf) with real actionability waits. Absence: `toBeHidden()`
for `display:none`, `toHaveCount(0)` for not rendered — the KB records
which; the wrong one fails for the wrong reason.

## Registration

A new page object is dead code until it is wired the way the existing ones
are — barrel export, session aggregator, fixture, whichever the repo uses.
Read how ONE existing page object is reached from a spec and do exactly
that. Cannot be wired → PARTIAL with the gap named, never a silently
unused file.

## Script conventions

- **Where code goes.** Test files hold only test cases — steps,
  verifications, assertions. A flow across several screens goes in the
  repo's app/navigation layer; test-data shaping in a shared test-data
  utility. Page objects you create take plain values — the test reads the
  data and passes them in (an existing one that reads data itself is
  reused as it is). Never copy a block between tests: two need it →
  extract it.
- **Constants** (timeouts, field limits) go in the repo's config/constants
  files grouped by purpose; create one only if none exists and say so.
- **Test data goes through the repo's own mechanism — always** (an
  AiBuddy fixture `td.<Key>`, data files, a typed module, env config);
  never hardcoded in the spec. Keys are the test-data sheet's headers
  VERBATIM (`td.From_Date`, `td['Exact Header']`); never re-cased. Values
  embedded in step text ("Enter '104002894'") are provisioning values and go
  through `td.*` too. Exception: fixed UI option labels the TC verifies
  stay literal in assertions. A data-keying tag the repo uses
  (`{ tag: ['@TCID:<id>:<td_id>'] }`) is load-bearing — emit it; a repo
  with none needs none.
- **Scope.** Change only the tests the task covers; never enable, disable
  or edit unrelated tests. Run the repo's formatter and linter on what you
  changed (never hand-format).
- **One spec file per feature area / TC-id group, never per TC.**
  Popup/app-window repos: every page-level call goes through the session
  object's page handle (copy the exemplar). No `beforeEach`/`afterEach`
  when the repo does setup via fixtures.

## Screenshots and verifications (overrides the exemplar)

Every expected result in the TC becomes a verification; the repo decides
the mode:

- **Recorded** — the repo has a result/VP helper (AiBuddy or similar):
  record the actual under the VP sheet's name, verbatim with typos (report
  them), one recorded VP per row; the reporting side compares and decides
  pass/fail (its comparison is an exact string match). Never assert a
  recorded value, never read the expected value from the helper or server,
  never use expected-value readers or variants where the script supplies
  the expected value. A VP name the server does not know is lost silently
  — check every name against the VP sheet; with no VP sheet, never rename
  one.
- **Asserted** — no such helper: assert the actual against the TC's
  expected result, soft where available so one failure does not hide the
  rest; wait for and assert the full expected value, never "at least 1".

Either way: read the actual from the element that shows it, at the step the
TC says — never a value built to match, never one an earlier assertion
already guarantees. Whitespace/line-break noise and state wording
("enabled", "displayed" → the TC's words) go through one shared helper.
Counts: baseline, then the change. Changes (masked → unmasked, sort,
status): compare before and after. Hard assertions only for preconditions
and structure the rest depends on. Each expected result ends as a
verification, a `// DRIFT:` note (real value vs expected) or a
`// BLOCKED:` note (no step or data for it).

**What to record, by the kind of expected value:** *literal* (message,
title, status, amount) → the on-screen text; *fixed part of a changing
message* → cut the changing part at its boundary; *state word* (display,
Displayed, enabled) → observe the state and record the sheet's exact word
when it holds, else its opposite (the repo's pair, else `not <word>`);
*outcome sentence* ("Successfully Landed On Next Page") → its on-screen
proof, record the sentence when it holds else what was seen; *count or
comparison* → the result of a check that can go either way; *depends on
test data* → the on-screen value. **Every recorded value must be able to
fail:** never the expected value or a constant after a hard check, never a
wait that can only end in the expected state, never record only on the
matching path.

**VP step (recorded mode):** one verification step per VP row — read,
record through the repo's helper, screenshot. The VP name is passed in by
the test (the sheet's exact name), never hardcoded in a method you create.
Playwright: `await vp('FI ID', (await tasks.isFiIdShown()) ? 'display' : 'not display', 'FI ID displayed');` — mirror the repo's own helper signature.

**Screenshots** — one per distinct state the TC cares about, through the
repo's own helper: in the reusable layer after a screen/tab/dialog opens, a
form is filled (before Submit), a state-changing action finishes, a
confirmation opens; transient evidence while visible; an optional
screenshot-name argument on steps tests may repeat (only on methods you
create); one per verification while its evidence is on screen unless that
exact screen was just captured. Never per click, in loading states, in
retry loops, in housekeeping, or for failure evidence the framework
captures. Names: the app's own title ("List of Files") or "<thing> <past
tense>", unique per test.

## Comment discipline

A comment is read by the next engineer opening the file, not by an auditor
of the run. Write one only when it tells the reader something the code
cannot and they would otherwise get wrong: `// DRIFT:` (sheet vs live, and
what the script does); `// BLOCKED:` / `// TODO-LOCATOR-NOT-VERIFIED` at
the exact line; a VP row with no observable in the steps; non-obvious
product behaviour that explains a surprising line ("'Yes' is pre-checked,
no click needed"); a constraint that breaks the test if simplified; a code
name that differs from the app's label. Numbered step comments (`// 3. …`)
mapping lines to the sheet's steps are structure — keep them when the
exemplar has them.

**Never emit:** locator provenance ("verified live 2026-09-21", KB paths,
probe names), repo-convention essays, self-justification, run bookkeeping
(run ids, chunk numbers, "flagged in the run report"), restating the code,
history, the same explanation twice, boilerplate headers. The test: would
this still be true and useful a year from now to someone who knows nothing
about this run? Provenance and reuse decisions belong in your report and
the PR body. The verify step greps the diff for narration and sends it
back.

## Static checks before claiming anything is done

```bash
npx tsc --noEmit            # or the repo's own typecheck script
npx playwright test --list  # proves the suite loads and the tests are discovered — no browser
```

Both must pass; `--list` proves what a typecheck alone cannot.
