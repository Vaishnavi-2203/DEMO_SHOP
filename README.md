# Demo Shop (AI Lens test target)

## Run
```
cd demo-shop
python -m http.server 8080
```
(or `npx serve -l 8080 .`). Open http://localhost:8080. Login credentials live in your local `.env` (`DEMO_USER`, `DEMO_PASSWORD`), never in the sheet.

## Test AI Lens end to end
1. `/install` then `/setup` (once). Use base URL `http://localhost:8080`.
2. `/design-tests requirements.md --name demo-shop` creates a test-case sheet from the requirements.
3. `/explore testcases.csv` walks the live app and reports each TC as correct / incorrect / blocked.
4. `/script-gen testcases.csv` generates Playwright scripts (needs a target automation repo; a new empty git repo works).
5. `/script-run <branch>` runs them and reports.

Known gotcha to check in reports: TC006 and the quantity rules depend on the cart state, so preconditions matter.
