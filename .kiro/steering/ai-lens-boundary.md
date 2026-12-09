---
inclusion: always
---

# The boundary

Four rules. They are not style preferences — each one is here because
breaking it produced a wrong result that a person had to catch.

## 1. Never edit or "improve" an existing test case

The sheet is the contract. A test case that is wrong comes back as an
`incorrect` verdict with the reason — it does not come back quietly fixed.
The people who own the test cases decide what they should say; this tool
reports what the product actually does.

`/explore`, `/script-gen` and `/script-run` never author or change a test
case. `/design-tests` is the one command that writes test cases, and only
into a **new** sheet it creates from the documents it was given — never into
an existing sheet, and never with behaviour those documents do not state.

## 2. Never invent a locator

A selector reaches emitted code one of three ways: reused from the target
repo's own page objects, taken from the knowledge base with a verified date,
or verified live during this run. Nothing else. A selector that cannot be
obtained one of those ways is a named `TODO-LOCATOR-NOT-VERIFIED` and a
PARTIAL result — never a plausible guess.

## 3. Credentials are NAMES, never values

Column names and environment-variable names may be written down, printed,
committed and discussed. Values may not — not in a config, a report, the
knowledge base, a commit, or chat. Values are read only inside the login
tools' own processes, which is why those tools exist. `secret-scan` gates
every hand-off.

## 4. Playwright TypeScript only

This repo generates and runs Playwright Test suites. Robot Framework,
pytest, and anything else are refused with a clear message rather than
attempted.

## When something is blocked

Say so, name the cause, and stop. A `blocked` or `PARTIAL` result with an
honest reason is a good outcome. A result that looks complete because the
gap was papered over is the one failure mode worth avoiding above all
others.
