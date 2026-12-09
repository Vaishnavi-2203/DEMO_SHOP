# AI Lens for Kiro

Five commands that design test cases from requirement documents, walk a live
web application driven by a test-case sheet, record what they verify, and turn
those sheets into Playwright TypeScript suites.

| Command       | Files                                                           | Does                                                                          |
| ------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `/setup`      | `.kiro/skills/setup/`                                           | One-time interview: prerequisites, product entry, sheet column mapping, walker |
| `/explore`    | `.kiro/skills/explore/` + `.kiro/agents/tc-explorer.md`         | Walks the product along a sheet → per-TC verdicts + knowledge-base update      |
| `/script-gen` | `.kiro/skills/script-gen/` + `.kiro/agents/tc-script-writer.md` | Sheet → `.spec.ts` suites and page objects on a branch, PR/MR raised; API-only and hybrid (UI + API step) test cases via Playwright's request API, grounded in an API spec |
| `/script-run` | `.kiro/skills/script-run/` + `.kiro/agents/tc-script-runner.md` | Runs a generated branch, fixes script defects once, re-runs once, reports      |
| `/design-tests` | `.kiro/skills/design-tests/` + `.kiro/agents/tc-designer.md` | BRDs, PRDs, API specs (any format) → requirements in the KB + a NEW test-case sheet with test data |

## The boundary

Never edit an existing test case; only `/design-tests` writes test cases, into
a new sheet. Never invent a locator. Credentials are
NAMES, never values. Playwright only. Full text:
`.kiro/steering/ai-lens-boundary.md` — always in context.

## Tooling

`tools/` is the whole toolkit: zero runtime dependencies, TypeScript run
directly by Node ≥ 22.18 (no build step). Every helper is a CLI an agent
runs with `node tools/<name>.ts`; `types.ts` declares what each emits.

- **Orchestration (one process each — the skills call these instead of a
  dozen shell steps):** `explore-preflight` / `explore-verify`,
  `scriptgen-preflight` / `scriptgen-verify`, `scriptrun-preflight` /
  `scriptrun-verify`, `design-preflight` / `design-verify`; what they share
  lives in `support.ts`.
- **Documents:** `doc-extract` (docx, pdf, pptx, xlsx, html, md, OpenAPI,
  Postman … → text), `office` (the zip formats, and the xlsx writer),
  `design-kb` (the KB's `.requirements/` folder — a dot-folder, which every
  `kb-brief` and `kb-lint`, here and in the Claude plugins, already skips, so
  exploration and generation never see it).
- **Sheets and credentials:** `parse-sheet` (any layout → the canonical TC
  model; `--compact` is the hand-off form), `login-fill` / `mint-session`
  (sign in without the agent seeing a value), `secret-scan` (names a leaking
  column, never a value), `probe` (JSON-driven live-DOM probe; the
  `live-probe-template` stays for flows the spec cannot express).
- **Observation:** `observe` (the in-page `__aiLens` digest the explorer
  reads a screen with in one call).
- **Knowledge base:** `kb-brief` (the compact read), `kb-lint` (the gate).
- **Repo:** `build-pageobject-index` (what exists, so it is reused),
  `summarize-results` (a Playwright JSON report → one line per test).
- **Diagnostics:** `inspect-agent-run`, `profile-run`, `kiro-usage` (where a
  session's credits went, per turn and per subagent).
- **Setup:** `kiro-permissions` — run by a person, never an agent.

```bash
npm run check    # tsc --noEmit + the test suite + power drift
```

## Configuration

Resolved first-hit-wins: `$AI_LENS_CONFIG` → `./.ai-lens/config.json` →
`~/.ai-lens/config.json`. Template: `config.example.json`; `/setup` writes
it. **No credential values live there.**

## Credits

Kiro bills every model request at the size of the context it carries. The
levers, in order: fewer requests (act and observe in one browser call;
mechanical steps in one tool), smaller context (compact TC files, briefs
instead of entries, append-only outputs), one run per session, and the
model (an agent with no `model:` pin inherits the session's, which Kiro
bills at 1.0× against 1.3× for a pinned Sonnet). Measured numbers and the
budget to expect: `docs/credits.md`.

## Kiro specifics that bite

- **Trust the workspace first.** Until it is trusted, Kiro loads nothing
  from `.kiro/` and says nothing.
- **Custom agents do not inherit steering.** Each agent names what it needs
  in `resources`; dropping that line makes it ignore every convention here.
- **`.kiro/settings/` and `~/.kiro/` are write-denied to the agent.**
  `mcp.json` is committed. Permissions come from
  `node tools/kiro-permissions.ts`, run by a **person**: relative patterns at
  workspace scope (`~/.kiro/workspace-roots/<sha256(workspace)[:16]>/permissions.yaml`),
  repos outside the workspace in a marked block at user scope — Kiro 1.4.178
  drops a workspace rule that names an outside path.
- **A background subagent cannot answer a permission prompt.** An
  unanswered one turns a run into `not-run` rows with no visible error.
