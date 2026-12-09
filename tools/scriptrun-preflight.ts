#!/usr/bin/env node
/**
 * scriptrun-preflight.ts — the whole `/script-run` preflight in ONE process.
 *
 * WHY THIS EXISTS
 * ---------------
 * Before the runner starts, /script-run checks about fifteen things: a
 * Playwright repo, the base branch, a reachable remote, a clean tree, the
 * branch checked out and fast-forwarded to its remote, how far it is behind
 * its base, the reuse index, the open PR, installed dependencies and
 * browsers, the scope, the sheet's test-data and verification-point tabs,
 * the env key names, the KB, live-probe readiness. Each was a separate model
 * request at the session's full context. Measured on a real Kiro run
 * (2026-11-13): 25 orchestrator calls in an 18-credit run, at 0.37 credits
 * per request. This runs them, writes the runner's brief, and prints one
 * JSON. The orchestrator keeps only the decisions that need judgment.
 *
 * USAGE
 *   node scriptrun-preflight.ts --branch <name> [--sheet <file>] [--tab <name>]
 *        [--product <key>] [--tc ID,ID] [--base <branch>] [--repo <dir>]
 *        [--out <dir>] [--screens a,b] [--config <file>]
 *        [--no-fix] [--no-live] [--no-kb-sync]
 *
 * OUTPUT (stdout, JSON): product, repo {path, branch, head, base, base_ref,
 * behind, host, remote, pr}, scope {source, tcs, specs, tests, run_command},
 * index, kb, sheet {path, tab, tabs, td_tab, vp_tab}, env, live, settings,
 * credential_source, files, checks[], warnings[], ready.
 * Exit 0 ready, 1 a check failed (named in `failed`), 2 usage.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import {
  PreflightError,
  automationRepoOf,
  classifyTabs,
  credentialSource,
  excludeIndex,
  findPr,
  firstLine,
  git,
  gitDirty,
  gitHead,
  gitHostOf,
  gitReachable,
  gitRemote,
  isGitRepo,
  kbLayout,
  liveReadiness,
  loadConfig,
  parseArgv,
  pickProduct,
  resolveBase,
  runTool,
  sh,
  slug,
  tcIdFrom,
  today,
} from "./support.ts";
import { describeLogin } from "./auth.ts";
import type { Check, TabInfo } from "./support.ts";
import type { CredentialSet } from "./types.ts";

let opts: Record<string, string | true>;
let positional: string[];
try {
  ({ opts, positional } = parseArgv(process.argv.slice(2), ["--branch", "--sheet", "--tab", "--product", "--tc", "--base", "--repo", "--out", "--screens", "--config"]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const str = (k: string): string | null => (typeof opts[k] === "string" ? (opts[k] as string) : null);
const branch = str("branch") ?? positional[0] ?? null;
if (!branch) {
  console.error("usage: node scriptrun-preflight.ts --branch <name> [--sheet <file>] [--tab T] [--product K] [--tc ID,ID] [--base B] [--repo DIR] [--out DIR] [--no-fix] [--no-live] …");
  process.exit(2);
}
const fix = !opts["no-fix"];
const checks: Check[] = [];
const warnings: string[] = [];
const ok = (name: string, detail: string) => checks.push({ name, ok: true, detail });
const fail: (name: string, detail: string) => never = (name, detail) => {
  checks.push({ name, ok: false, detail });
  throw new PreflightError(name, detail);
};
const out: Record<string, unknown> = { checks, warnings };

interface ListedTest { title: string; file: string; line: number; tcid: string | null }

try {
  const { path: configPath, config } = loadConfig(str("config"));
  const { key, product } = pickProduct(config, str("product"));
  ok("config", configPath);
  out.product = key;
  const d = config.defaults ?? {};
  if (product.framework && product.framework !== "playwright-ts") fail("framework", `product "${key}" names framework "${product.framework}" — /script-run runs Playwright Test only`);
  const sheetArg = str("sheet");
  // A run needs only the branch (and optionally --tc). The sheet adds three
  // things when it is given: a login for live probes, the values the secret
  // scan checks against, and the exact VP names a fix may rename to. Without
  // it, the product's credentials entry signs live probes in, and no
  // verification point is renamed.
  if (fix && !sheetArg) warnings.push(`no --sheet: ${product.credentials?.env_file ? "live probes sign in with the product's credentials entry" : "no live probes (no product credentials entry either)"}; no verification point is renamed`);

  // ── the repo: Playwright Test only ─────────────────────────────────────
  const repo = str("repo") ? resolve(str("repo")!) : automationRepoOf(product) ? resolve(automationRepoOf(product)!) : fail("repo", `product "${key}" has no automation_repo — pass --repo`);
  if (!isGitRepo(repo)) fail("repo", `${repo} is not a git repository`);
  const pwConfig = ["ts", "js", "mjs", "cjs", "mts", "cts"].map((e) => `playwright.config.${e}`).find((f) => existsSync(join(repo, f)));
  const pkg = existsSync(join(repo, "package.json")) ? JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) : null;
  if (!pwConfig || !(pkg?.dependencies?.["@playwright/test"] || pkg?.devDependencies?.["@playwright/test"])) {
    const robot = git(repo, ["ls-files", "*.robot"]).stdout.trim();
    fail("framework", robot ? `${repo} holds Robot Framework suites — /script-run runs Playwright Test only` : `${repo} is not a Playwright Test repo (needs playwright.config.* and @playwright/test in package.json)`);
  }

  // ── remote, clean tree, base ───────────────────────────────────────────
  const remote = gitRemote(repo) ?? fail("remote", "the repo has no origin remote — the fixes are pushed to the branch, so it must exist on one");
  const reach = gitReachable(repo);
  if (!reach.ok) fail("remote", `${reach.detail} — connect the VPN / fix access; the run would end unable to push its fixes`);
  const host = gitHostOf(remote, config.known_git_hosts);
  excludeIndex(repo);
  const dirty = gitDirty(repo);
  if (dirty.length) fail("clean-tree", `uncommitted changes (${dirty.slice(0, 5).join(", ")}) — commit or stash them; the runner commits its fixes on this tree`);
  const base = resolveBase(repo, str("base") ?? product.base_branch ?? d.base_branch ?? null, true) ?? fail("base-branch", "could not resolve the base branch (no --base, no config base_branch, origin/HEAD unknown) — ask the user; never assume main");
  if (branch === base) fail("branch", `${branch} is the base branch — fixes are never pushed to the base; name the generated branch`);

  // ── the branch: on the remote, checked out, tracking it, fast-forwarded ─
  const onRemote = git(repo, ["ls-remote", "--heads", "origin", branch], 30_000);
  if (onRemote.status !== 0 || !onRemote.stdout.trim()) fail("branch", `origin has no branch ${branch} — check the name, or push it first`);
  const fetched = git(repo, ["fetch", "origin", base, branch], 90_000);
  if (fetched.status !== 0) fail("fetch", `git fetch origin ${base} ${branch}: ${firstLine(fetched.stderr)}`);
  const baseRef = `origin/${base}`;
  const remoteRef = `origin/${branch}`;
  const count = (range: string): number => Number(git(repo, ["rev-list", "--count", range]).stdout.trim() || 0);
  if (git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status !== 0) {
    const sw = git(repo, ["switch", "-c", branch, "--track", remoteRef]);
    if (sw.status !== 0) fail("branch", `git switch -c ${branch} --track ${remoteRef}: ${firstLine(sw.stderr)}`);
  } else {
    const sw = git(repo, ["switch", branch]);
    if (sw.status !== 0) fail("branch", `git switch ${branch}: ${firstLine(sw.stderr)}`);
    const ahead = count(`${remoteRef}..${branch}`);
    if (ahead) fail("branch", `local ${branch} has ${ahead} commit(s) that are not on ${remoteRef} — push or drop them first; the fixes go on top of ${remoteRef}`);
    if (count(`${branch}..${remoteRef}`)) {
      const ff = git(repo, ["merge", "--ff-only", remoteRef]);
      if (ff.status !== 0) fail("branch", `fast-forward to ${remoteRef}: ${firstLine(ff.stderr)}`);
    }
    git(repo, ["branch", `--set-upstream-to=${remoteRef}`]);
  }
  const head = gitHead(repo)!;
  let behind = 0;
  if (git(repo, ["merge-base", "--is-ancestor", baseRef, "HEAD"]).status !== 0) {
    behind = count(`HEAD..${baseRef}`);
    warnings.push(`${branch} is ${behind} commit(s) behind ${baseRef} — the report says so; code that landed since may be duplicated on the branch. Never merge the base into it here.`);
  }
  const prLookup = findPr(repo, host, branch, remote);
  const pr = prLookup && !("error" in prLookup) ? prLookup : null;
  if (!prLookup) warnings.push(`no open PR/MR for ${branch} — the run still happens; the report is not commented anywhere`);
  else if ("error" in prLookup) warnings.push(`could not look up the PR/MR (${prLookup.error}) — the report will not be commented`);
  ok("repo", `${repo} on ${branch} @ ${head.slice(0, 10)} (base ${baseRef}${behind ? `, ${behind} behind` : ""}${pr ? `, PR #${pr.number}` : ""})`);
  out.repo = { path: repo, branch, head, base, base_ref: baseRef, behind, host, remote: remote.replace(/\/\/[^@]+@/, "//"), pr };

  // ── dependencies ───────────────────────────────────────────────────────
  if (!existsSync(join(repo, "node_modules"))) fail("dependencies", `node_modules missing — run \`npm ci && npx playwright install\` in ${repo}`);
  const browserGap = browserProblem(repo, readFileSync(join(repo, pwConfig!), "utf8"));
  if (browserGap) fail("dependencies", browserGap);
  ok("dependencies", "node_modules present");

  // ── reuse index on the checked-out branch ──────────────────────────────
  const idx = runTool("build-pageobject-index", [repo], { timeoutMs: 120_000 });
  if (idx.status !== 0) fail("index", `build-pageobject-index: ${firstLine(idx.stderr) || firstLine(idx.stdout)}`);
  const indexFile = join(repo, ".index", "pageobjects.json");
  ok("index", indexFile);
  out.index = { file: indexFile };

  // ── scope: list the tests (this also proves the repo's test command runs) ─
  const wanted = str("tc") ? str("tc")!.split(",").map((s) => s.trim()).filter(Boolean) : null;
  let listFiles: string[] = [];
  if (!wanted) {
    listFiles = git(repo, ["diff", "--name-only", `${baseRef}...HEAD`]).stdout.split("\n").filter((f) => /\.(spec|test)\.[cm]?[jt]s$/.test(f) && existsSync(join(repo, f)));
    if (!listFiles.length) fail("scope", `no spec file changed on ${branch} since it left ${baseRef} — name the test cases with --tc`);
  }
  const ls = sh("npx", ["playwright", "test", "--list", "--reporter=json", ...listFiles], { cwd: repo, timeoutMs: 240_000 });
  let report: { config?: { rootDir?: string }; suites?: unknown[]; errors?: { message?: string }[] };
  try {
    report = JSON.parse(ls.stdout);
  } catch {
    fail("list", `\`npx playwright test --list\` did not run: ${firstLine(ls.stderr) || firstLine(ls.stdout) || `exit ${ls.status}`} — the runner's command would fail the same way`);
  }
  if (report.errors?.length) fail("list", `\`npx playwright test --list\`: ${firstLine(String(report.errors[0]?.message ?? "error")).slice(0, 300)}`);
  const listed = listTests(report, repo);
  let selected: ListedTest[];
  if (wanted) {
    const want = new Set(wanted.map((w) => w.toLowerCase()));
    selected = listed.filter((t) => t.tcid && want.has(t.tcid.toLowerCase()));
    const found = new Set(selected.map((t) => t.tcid!.toLowerCase()));
    const missing = wanted.filter((w) => !found.has(w.toLowerCase()));
    if (!selected.length) fail("scope", `no test carries ${wanted.join(", ")} — a test's id comes from its @TCID tag or its title`);
    if (missing.length) warnings.push(`no test carries ${missing.join(", ")} — left out of scope`);
  } else {
    selected = listed;
    const noId = selected.filter((t) => !t.tcid);
    if (noId.length) warnings.push(`${noId.length} changed test(s) carry no TC id (${noId.slice(0, 3).map((t) => `${t.file}:${t.line}`).join(", ")}) — they run, but have no report row`);
    if (!selected.some((t) => t.tcid)) fail("scope", "the changed specs hold no test with a TC id — name the test cases with --tc");
  }
  const ids = [...new Set(selected.map((t) => t.tcid).filter((x): x is string => !!x))];
  const specs = [...new Set(selected.map((t) => t.file))];
  const grep = wanted ? `\\b(${ids.map((i) => i.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b` : null;
  const runCommand = `npx playwright test ${specs.join(" ")}${grep ? ` --grep "${grep}"` : ""} --reporter=json`;
  ok("scope", `${ids.length} TC(s) in ${specs.length} spec file(s) (${wanted ? "--tc" : `changed since ${baseRef}`})`);
  out.scope = { source: wanted ? "tc" : "diff", tcs: ids, specs, tests: selected.slice(0, 200).map((t) => ({ id: t.tcid, title: t.title, file: t.file, line: t.line })), run_command: runCommand };

  // ── the sheet: TD and VP tabs (names only) ─────────────────────────────
  const outDir = str("out") ? resolve(str("out")!) : mkdtempSync(join(tmpdir(), `ailens-run-${slug(key)}-`));
  mkdirSync(join(outDir, "run1"), { recursive: true });
  mkdirSync(join(outDir, "run2"), { recursive: true });
  let sheetPath: string | null = null;
  let tab: string | null = null;
  let tabs: TabInfo[] = [];
  let credentialColumns: CredentialSet[] = [];
  if (sheetArg) {
    sheetPath = resolve(sheetArg);
    if (!existsSync(sheetPath)) fail("sheet", `no such file: ${sheetPath}`);
    tab = str("tab") ?? product.sheet?.tab ?? null;
    const map = product.sheet ? JSON.stringify(product.sheet) : null;
    const common = [sheetPath, ...(tab ? [tab] : []), ...(map ? ["--map", map] : [])];
    const cols = runTool("parse-sheet", [...common, "--columns"]);
    if (cols.status === 0) {
      credentialColumns = JSON.parse(cols.stdout).credential_columns ?? [];
      const norm = runTool("parse-sheet", [...common, "--normalize", "--compact", "--tc", ids.join(",")]);
      if (norm.status === 0) {
        const have = new Set((JSON.parse(norm.stdout).tcs as { id: string }[]).map((t) => t.id.toLowerCase()));
        const absent = ids.filter((i) => !have.has(i.toLowerCase()));
        if (absent.length) warnings.push(`no sheet row for ${absent.join(", ")} — their test data and verification points cannot be checked against the sheet`);
      }
    } else warnings.push(`the test-case tab could not be read (${firstLine(cols.stderr)}) — only the test-data and verification-point tabs are used`);
    tabs = classifyTabs(sheetPath, tab);
  }
  const tdTab = tabs.find((t) => t.kind === "test-data")?.name ?? null;
  const vpTab = tabs.find((t) => t.kind === "verification-points")?.name ?? null;
  if (sheetPath) {
    if (!vpTab) warnings.push("no verification-point tab in the sheet — the runner never renames a verification point");
    ok("sheet", `${basename(sheetPath)}: test data ${tdTab ? `"${tdTab}"` : "—"}, verification points ${vpTab ? `"${vpTab}"` : "—"}`);
  }
  out.sheet = sheetPath ? { path: sheetPath, tab, tabs, td_tab: tdTab, vp_tab: vpTab } : null;

  // ── environment: key NAMES only ────────────────────────────────────────
  const example = [".env.example", ".env.sample", ".env.template"].find((f) => existsSync(join(repo, f)));
  if (example) {
    const names = envNames(readFileSync(join(repo, example), "utf8"), false);
    const have = new Set([...(existsSync(join(repo, ".env")) ? envNames(readFileSync(join(repo, ".env"), "utf8"), true) : []), ...Object.keys(process.env).filter((k) => process.env[k])]);
    const missing = names.filter((n) => !have.has(n));
    if (missing.length) fail("environment", `${missing.join(", ")} not set (names from ${example}) — set them in ${join(repo, ".env")}; no value is read or printed here`);
    ok("environment", `${names.length} key name(s) from ${example} set`);
    out.env = { example, keys: names.length };
  } else {
    ok("environment", "no .env.example in the repo — nothing to check");
    out.env = { example: null, keys: 0 };
  }

  // ── KB (optional) ──────────────────────────────────────────────────────
  const kb = product.kb_repo ? resolve(product.kb_repo) : null;
  let kbInfo: Record<string, unknown> = { path: null };
  if (kb) {
    if (!isGitRepo(kb) || !gitHead(kb)) fail("kb", `${kb} is not a git repo with commits`);
    const kdirty = gitDirty(kb);
    const kreach = gitReachable(kb);
    if (kdirty.length) warnings.push(`KB clone is dirty (${kdirty.length} path(s)) — leftover knowledge to push, or another run live?`);
    const pulled = !opts["no-kb-sync"] && kreach.ok && !kdirty.length ? git(kb, ["pull", "--ff-only"], 60_000).status === 0 : false;
    const kbBase = gitHead(kb)!;
    const screens = str("screens");
    const brief = runTool("kb-brief", ["--kb", kb, "--max-bytes", "16000", ...(screens ? ["--screens", screens] : [])]);
    writeFileSync(join(outDir, "kb-brief.md"), brief.status === 0 ? brief.stdout : "# KB brief\n\n(no KB entries yet)\n");
    kbInfo = { path: kb, head: kbBase, format: product.kb_format ?? kbLayout(kb), brief: join(outDir, "kb-brief.md"), reachable: kreach.ok, pulled };
    ok("kb", `${kb} @ ${kbBase.slice(0, 10)}`);
  }
  out.kb = kbInfo;

  // ── live probes: login resolvable by NAME, Playwright present ──────────
  const liveAllowed = fix && !opts["no-live"] && (!!sheetPath || !!product.credentials?.env_file) && ((product as { live_walk?: { enabled?: boolean } }).live_walk?.enabled ?? d.live_walk?.enabled ?? true);
  let live: { allowed: boolean; ready: boolean; missing: string[]; spec: string | null; source?: string | null } = { allowed: false, ready: false, missing: [fix ? (sheetPath || product.credentials?.env_file ? "live probes disabled" : "no sheet and no product credentials entry") : "--no-fix"], spec: null };
  if (liveAllowed) {
    live = liveReadiness({ product, sheetPath: sheetPath ?? "", tcTab: tab, tabs, credentialColumns, firstTc: ids[0]!, outDir });
    if (!live.ready) warnings.push(`live probes are NOT ready: ${live.missing.join("; ")} — a failure that needs a live look stays unfixed`);
  }
  out.live = live;
  out.settings = { fix, live: liveAllowed && live.ready };
  out.credential_source = credentialSource(product, sheetPath, tab, credentialColumns, tabs);

  // ── the runner's brief ─────────────────────────────────────────────────
  const files = { out: outDir, brief: join(outDir, "runner-brief.md"), preflight: join(outDir, "preflight.json"), run1: join(outDir, "run1", "report.json"), run2: join(outDir, "run2", "report.json"), report_csv: join(outDir, "execution-report.csv"), report_md: join(outDir, "execution-report.md") };
  writeFileSync(files.brief, runnerBrief({ key, repo, branch, head, baseRef, behind, indexFile, note: product.note ?? "", selected, ids, runCommand, files, fix, sheetPath, tdTab, vpTab, live, kb: kbInfo, login: describeLogin(product.login) }));
  out.files = files;
  out.ready = true;
  writeFileSync(files.preflight, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out));
  process.exit(0);
} catch (e) {
  if (e instanceof PreflightError) {
    out.ready = false;
    out.failed = { check: e.check, detail: e.message };
    console.log(JSON.stringify(out));
    process.exit(1);
  }
  console.error(String((e as Error).stack ?? e));
  process.exit(1);
}

/** Tests from `playwright test --list --reporter=json`, with repo-relative files. */
function listTests(report: { config?: { rootDir?: string }; suites?: unknown[] }, repo: string): ListedTest[] {
  interface Suite { file?: string; specs?: { title: string; file?: string; line?: number; tags?: string[] }[]; suites?: Suite[] }
  // Playwright reports real paths; the repo path may run through a symlink (macOS /var → /private/var)
  const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  const rootDir = real(report.config?.rootDir ?? repo);
  const repoReal = real(repo);
  const tests: ListedTest[] = [];
  const walk = (s: Suite, file?: string): void => {
    for (const sp of s.specs ?? []) tests.push({ title: sp.title, file: relative(repoReal, real(resolve(rootDir, sp.file ?? file ?? ""))), line: sp.line ?? 0, tcid: tcIdFrom(sp.tags ?? [], sp.title) });
    for (const c of s.suites ?? []) walk(c, s.file ?? file);
  };
  for (const s of (report.suites ?? []) as Suite[]) walk(s, s.file);
  return tests;
}

/** Chromium missing for a config that uses it. playwright-core not resolvable → the run itself will say. */
function browserProblem(repo: string, configText: string): string | null {
  if (/firefox|webkit/i.test(configText) && !/chromium|chrome|edge/i.test(configText)) return null;
  try {
    const core = createRequire(join(repo, "package.json"))("playwright-core") as { chromium: { executablePath(): string } };
    return existsSync(core.chromium.executablePath()) ? null : `Playwright's Chromium is not installed for this repo — run \`npx playwright install\` in ${repo}`;
  } catch {
    return null;
  }
}

/** KEY names from a dotenv file; `withValue` keeps only keys that have one. Values are never returned. */
function envNames(text: string, withValue: boolean): string[] {
  const names: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && (!withValue || m[2]!.replace(/^["']|["']$/g, "").trim() !== "")) names.push(m[1]!);
  }
  return names;
}

function runnerBrief(b: {
  login: string;
  key: string; repo: string; branch: string; head: string; baseRef: string; behind: number; indexFile: string; note: string;
  selected: ListedTest[]; ids: string[]; runCommand: string; files: Record<string, string>; fix: boolean;
  sheetPath: string | null; tdTab: string | null; vpTab: string | null;
  live: { allowed: boolean; ready: boolean; missing: string[]; spec: string | null; source?: string | null }; kb: Record<string, unknown>;
}): string {
  const run = (n: 1 | 2) => `${b.runCommand} > ${b.files.out}/run${n}/report.json 2> ${b.files.out}/run${n}/console.log
node tools/summarize-results.ts --playwright ${b.files[`run${n}`]} --tc ${b.ids.join(",")}`;
  return `# AI Lens script-run — runner brief · product \`${b.key}\` · ${today()}

These are your reads. **Do not re-derive any of them**: the branch is checked
out, the scope is resolved, the index is built, the remote and the
dependencies are checked.

## Repo

- path: \`${b.repo}\`
- branch **checked out**, tracking \`origin/${b.branch}\`, at \`${b.head.slice(0, 12)}\`: \`${b.branch}\` — commit each fix here by explicit path; never switch branches, never push
- base: \`${b.baseRef}\` — ${b.behind ? `the branch is **${b.behind} commit(s) behind** it; put that in the report's totals line` : "the branch contains it"}
- reuse index (built on this branch): \`${b.indexFile}\` — \`node tools/build-pageobject-index.ts ${b.repo} --find "<words>"\` before a fix adds a locator or method
${b.note ? `- product note: ${b.note}\n` : ""}
## Scope — ${b.ids.length} TC${b.ids.length === 1 ? "" : "s"}

${b.selected.filter((t) => t.tcid).map((t) => `- ${t.tcid} — ${t.title} (\`${t.file}:${t.line}\`)`).join("\n")}

The approved command form — use exactly this (it is what was checked):

\`\`\`bash
${run(1)}
\`\`\`

The re-run is the same into \`run2\`:

\`\`\`bash
${run(2)}
\`\`\`

## Fixes — ${b.fix ? "ALLOWED: one pass, `script` failures only" : "NOT ALLOWED (--no-fix): run1, classify, report, stop — no run2, no commits"}

## Sheet

${b.sheetPath ? `- \`${b.sheetPath}\`
- test-data tab: ${b.tdTab ? `\`${b.tdTab}\`` : "none — the test-case tab holds the data columns"}
- verification-point tab: ${b.vpTab ? `\`${b.vpTab}\` — a VP name is only ever corrected to its exact name there` : "**none — never rename a verification point** (`failed — unfixed`, \"VP sheet not provided\")"}` : b.fix ? "- none given: **never rename a verification point** (`failed — unfixed`, \"VP sheet not provided\"); test data is what the specs and the repo's data files hold" : "- none (--no-fix run)"}

## Sign-in — ${b.login}

A failure AT sign-in (a login step not found, a code refused, a page that never opens) is \`environment\`, never a script fix — unless the test's own login code is wrong for this sign-in (wrong step order, a password step on an OTP login), which is \`script\`.

## Live probes — ${b.live.allowed ? (b.live.ready ? "READY" : "NOT READY") : "OFF"}

${b.live.allowed && b.live.ready
    ? `Copy \`${b.live.spec}\` (its \`credentials\` block resolves the login by NAME from the ${b.live.source}), add \`start\`, \`actions\` and \`probes\` for the failing screen, run \`node tools/probe.ts <spec>\`. Never put a credential or URL in the spec; never the MCP browser for an authenticated session.`
    : `${b.live.allowed ? `Not ready: ${b.live.missing.join("; ")}.` : "Off for this run."} A failure that needs a live look stays \`failed — unfixed\`, with that reason.`}

## Knowledge base

${b.kb.path ? `- \`${b.kb.path}\`, \`KB_BASE\` = \`${b.kb.head}\`; your read: \`${b.kb.brief}\`
- append only what you verified live, by section; \`node tools/kb-lint.ts ${b.kb.path} --since ${b.kb.head}\`; commit by explicit path; do not push` : "- none configured"}

## Finish

Write \`${b.files.report_csv}\` — header exactly \`Test Case Id,First Run,Cause,Fix,Final Run,Notes\`, one row per TC above (${b.ids.join(", ")}) — and \`${b.files.report_md}\`. The caller's verify step checks both against the run reports, so state what the runs showed. Return the totals, the per-test table, fix commits, findings for the test-case owners, and a timing line.
`;
}
