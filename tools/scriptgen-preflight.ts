#!/usr/bin/env node
/**
 * scriptgen-preflight.ts — the whole `/script-gen` batch preflight in ONE
 * process.
 *
 * WHY THIS EXISTS
 * ---------------
 * The /script-gen intake is a dozen deterministic checks — remote reachable,
 * tree clean, base branch resolved, work branch created from the FETCHED
 * base, reuse index built on that tree, KB synced and briefed, sheet parsed,
 * TD/VP tabs found, live-probe readiness — each of which was a separate
 * model request at the main session's full context. Measured on a real Kiro
 * run (2026-11-13): the orchestrator also read 146 repo files by hand to
 * "see what exists", which is exactly what the reuse index is for. This tool
 * runs the checks, writes the writer's brief, and prints one summary. The
 * orchestrator keeps the two decisions that need judgment: which KB screens
 * are gaps worth an explore run, and what to do with the verified result.
 *
 * USAGE
 *   node scriptgen-preflight.ts --product <key> --sheet <file> [--tab <name>]
 *        [--tc ID,ID] [--base <branch>] [--branch <existing>] [--repo <dir>]
 *        [--out <dir>] [--screens a,b] [--config <file>] [--no-live]
 *        [--no-mutation] [--no-kb-sync] [--slug <text>] [--api-spec <file|dir>[,…]]
 *
 * API STEPS: each TC is classed ui / api / hybrid (API steps inside a UI
 * flow). For api and hybrid TCs the brief carries the API spec (--api-spec,
 * else the product's `api.spec`, extracted by doc-extract.ts), the repo's
 * existing API client files, and the base-URL / auth env-var NAMES from the
 * product's `api` block.
 *
 * OUTPUT (stdout, JSON): product, repo {path, base, branch, created, behind,
 * host}, index {file, counts}, kb {path, head, format, brief, missing[]},
 * sheet {mapping, tcs, tabs[]}, live {allowed, ready, missing, spec}, files,
 * checks[], warnings[]. Exit 0 ready, 1 a check failed (named), 2 usage.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import {
  PreflightError,
  automationRepoOf,
  classifyTabs,
  credentialSource,
  excludeIndex,
  git,
  gitDirty,
  gitHead,
  gitReachable,
  gitHostOf,
  gitRemote,
  isGitRepo,
  kbLayout,
  liveReadiness,
  loadConfig,
  parseArgv,
  pickProduct,
  resolveBase,
  runTool,
  slug,
  apiKind,
  apiAuthText,
  filesDirOf,
  testDataRows,
  uploadsIn,
  stamp,
  today,
} from "./support.ts";
import type { Check, UploadRef } from "./support.ts";
import type { ApiConfig, CredentialSet } from "./types.ts";
import { extractAll } from "./doc-extract.ts";
import { describeLogin } from "./auth.ts";

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), ["--product", "--sheet", "--tab", "--tc", "--base", "--branch", "--repo", "--out", "--screens", "--config", "--slug", "--api-spec"]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const str = (k: string): string | null => (typeof opts[k] === "string" ? (opts[k] as string) : null);
const sheet = str("sheet");
if (!sheet) {
  console.error("usage: node scriptgen-preflight.ts --product <key> --sheet <file> [--tab T] [--tc ID,ID] [--base B] [--branch existing] [--out DIR] …");
  process.exit(2);
}
const checks: Check[] = [];
const warnings: string[] = [];
const ok = (name: string, detail: string) => checks.push({ name, ok: true, detail });
const fail: (name: string, detail: string) => never = (name, detail) => {
  checks.push({ name, ok: false, detail });
  throw new PreflightError(name, detail);
};
const out: Record<string, unknown> = { checks, warnings };

try {
  const { path: configPath, config } = loadConfig(str("config"));
  const { key, product } = pickProduct(config, str("product"));
  ok("config", configPath);
  out.product = key;
  const d = config.defaults ?? {};
  if (product.framework && product.framework !== "playwright-ts") fail("framework", `product "${key}" names framework "${product.framework}" — this tool generates Playwright TypeScript only`);

  // ── target repo ────────────────────────────────────────────────────────
  const repo = str("repo") ? resolve(str("repo")!) : automationRepoOf(product) ? resolve(automationRepoOf(product)!) : fail("repo", `product "${key}" has no automation_repo`);
  if (!isGitRepo(repo)) fail("repo", `${repo} is not a git repository`);
  const pkg = existsSync(join(repo, "package.json")) ? JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) : null;
  if (!pkg || !(pkg.dependencies?.["@playwright/test"] || pkg.devDependencies?.["@playwright/test"])) fail("framework", `${repo} has no @playwright/test in package.json — not a Playwright Test repo`);
  const nodeModules = existsSync(join(repo, "node_modules"));
  if (!nodeModules) warnings.push("node_modules missing in the automation repo — run `npm ci` there; typecheck and `playwright test --list` cannot run until then");
  const remote = gitRemote(repo);
  const host = gitHostOf(remote, config.known_git_hosts);
  if (remote) {
    const reach = gitReachable(repo);
    if (!reach.ok) fail("remote", `automation repo origin: ${reach.detail} — connect the VPN / fix access before generating (the final push would fail)`);
  }
  // exclude the index locally, then the concurrency guard
  excludeIndex(repo);
  const prefix = (product as any).branch_prefix ?? d.branch_prefix ?? "aigen/";
  const current = git(repo, ["branch", "--show-current"]).stdout.trim();
  const dirty = gitDirty(repo);
  const named = str("branch");
  if (dirty.length) fail("clean-tree", `automation repo has uncommitted changes (${dirty.slice(0, 5).join(", ")}) — commit or stash them; one clone per engineer`);
  if (!named && current.startsWith(prefix)) fail("clean-tree", `HEAD is on an in-progress ${prefix}* branch (${current}) — finish or abandon it, then check out the base`);
  // base branch
  const base = resolveBase(repo, str("base") ?? product.base_branch ?? d.base_branch ?? null, !!remote);
  if (!base) fail("base-branch", "could not resolve the base branch (no --base, no config base_branch, origin/HEAD unknown) — ask the user; never assume main");
  if (remote) {
    const f = git(repo, ["fetch", "origin", base], 90_000);
    if (f.status !== 0) fail("base-branch", `git fetch origin ${base} failed: ${f.stderr.trim().split("\n")[0]}`);
  }
  const baseRef = remote ? `origin/${base}` : base;
  if (git(repo, ["rev-parse", "--verify", "--quiet", baseRef]).status !== 0) fail("base-branch", `${baseRef} does not exist`);
  // work branch
  let branch: string;
  let created = false;
  let behind = 0;
  if (named) {
    if (git(repo, ["rev-parse", "--verify", "--quiet", named]).status !== 0) fail("branch", `named branch ${named} does not exist locally`);
    const anc = git(repo, ["merge-base", "--is-ancestor", baseRef, named]);
    if (anc.status !== 0) {
      behind = Number(git(repo, ["rev-list", "--count", `${named}..${baseRef}`]).stdout.trim() || 0);
      fail("branch", `${named} is ${behind} commit(s) behind ${baseRef} — update it (or generate on a new branch); an index over a stale tree re-creates what already merged`);
    }
    if (current !== named) {
      const sw = git(repo, ["switch", named]);
      if (sw.status !== 0) fail("branch", `git switch ${named}: ${sw.stderr.trim().split("\n")[0]}`);
    }
    branch = named;
  } else {
    branch = `${prefix}${stamp().slice(0, 13).replace("-", "-")}-${slug(str("slug") ?? basename(sheet).replace(/\.[^.]+$/, ""))}`;
    const sw = git(repo, ["switch", "-c", branch, "--no-track", baseRef]);
    if (sw.status !== 0) fail("branch", `git switch -c ${branch}: ${sw.stderr.trim().split("\n")[0]}`);
    created = true;
  }
  ok("repo", `${repo} on ${branch} (base ${baseRef}${created ? ", created" : ""})`);
  out.repo = { path: repo, base, base_ref: baseRef, branch, created, behind, host, remote: remote ? remote.replace(/\/\/[^@]+@/, "//") : null, node_modules: nodeModules };

  // ── reuse index on the checked-out tree ────────────────────────────────
  const idx = runTool("build-pageobject-index", [repo], { timeoutMs: 120_000 });
  if (idx.status !== 0) fail("index", `build-pageobject-index: ${idx.stderr.trim().split("\n")[0] || idx.stdout.trim().split("\n")[0]}`);
  const indexFile = join(repo, ".index", "pageobjects.json");
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : null;
  ok("index", `${indexFile}${index ? ` — ${JSON.stringify(index.counts)}` : ""}`);
  out.index = { file: indexFile, counts: index?.counts ?? null, duplicates: index?.duplicates?.length ?? 0 };

  // ── KB ─────────────────────────────────────────────────────────────────
  const kb = product.kb_repo ? resolve(product.kb_repo) : null;
  let kbInfo: Record<string, unknown> = { path: null };
  const outDir = str("out") ? resolve(str("out")!) : mkdtempSync(join(tmpdir(), `ailens-gen-${slug(key)}-`));
  mkdirSync(outDir, { recursive: true });
  if (kb) {
    if (!isGitRepo(kb) || !gitHead(kb)) fail("kb", `${kb} is not a git repo with commits`);
    const kdirty = gitDirty(kb);
    const reach = gitReachable(kb);
    let pulled = false;
    if (kdirty.length) warnings.push(`KB clone is dirty (${kdirty.length} path(s)) — leftover knowledge to push, or another run live?`);
    if (!opts["no-kb-sync"] && reach.ok && !kdirty.length) pulled = git(kb, ["pull", "--ff-only"], 60_000).status === 0;
    const kbBase = gitHead(kb)!;
    const screens = str("screens");
    const brief = runTool("kb-brief", ["--kb", kb, "--max-bytes", "24000", ...(screens ? ["--screens", screens] : [])]);
    const briefText = brief.status === 0 ? brief.stdout : "# KB brief\n\n(no KB entries yet)\n";
    writeFileSync(join(outDir, "kb-brief.md"), briefText);
    let missing: string[] = [];
    if (screens) {
      const m = runTool("kb-brief", ["--kb", kb, "--screens", screens, "--missing"]);
      if (m.status === 0) missing = JSON.parse(m.stdout).missing ?? [];
    }
    kbInfo = { path: kb, head: kbBase, format: product.kb_format ?? kbLayout(kb), brief: join(outDir, "kb-brief.md"), brief_bytes: Buffer.byteLength(briefText), missing, reachable: reach.ok, pulled };
    ok("kb", `${kb} @ ${kbBase.slice(0, 10)}${missing.length ? ` — no entry for: ${missing.join(", ")}` : ""}`);
  } else warnings.push("no kb_repo configured — generation runs without KB grounding");
  out.kb = kbInfo;

  // ── sheet + tabs ───────────────────────────────────────────────────────
  const sheetPath = resolve(sheet);
  if (!existsSync(sheetPath)) fail("sheet", `no such file: ${sheetPath}`);
  const map = product.sheet ? JSON.stringify(product.sheet) : null;
  const tab = str("tab") ?? product.sheet?.tab ?? null;
  const common = [sheetPath, ...(tab ? [tab] : []), ...(map ? ["--map", map] : [])];
  const cols = runTool("parse-sheet", [...common, "--columns"]);
  if (cols.status !== 0) fail("sheet", `parse-sheet --columns: ${cols.stderr.trim().split("\n")[0]}`);
  const colInfo = JSON.parse(cols.stdout);
  const tcArg = str("tc");
  const norm = runTool("parse-sheet", [...common, "--normalize", "--compact", ...(tcArg ? ["--tc", tcArg] : [])]);
  if (norm.status !== 0) fail("sheet", `parse-sheet --normalize: ${norm.stderr.trim().split("\n")[0]}`);
  const normalized = JSON.parse(norm.stdout) as { tcs: { id: string; title?: string; module?: string }[]; warnings?: string[] };
  for (const w of normalized.warnings ?? []) warnings.push(`sheet: ${w}`);
  if (!normalized.tcs.length) fail("sheet", tcArg ? `none of --tc ${tcArg} found` : "the sheet has no test cases");
  writeFileSync(join(outDir, "tcs.json"), norm.stdout);
  const needsConfirmation = !map && colInfo.confidence !== "high";
  if (needsConfirmation) warnings.push(`column mapping confidence is ${colInfo.confidence} — confirm with the user before generating`);
  // other tabs: what each holds (names only)
  const tabs = classifyTabs(sheetPath, tab);
  ok("sheet", `${normalized.tcs.length} TC(s), mapping ${map ? "from config" : `detected (${colInfo.confidence})`}${tabs.length > 1 ? `; tabs: ${tabs.map((t) => `${t.name}=${t.kind}`).join(", ")}` : ""}`);
  out.sheet = { path: sheetPath, tab, mapping: colInfo.columns, confidence: colInfo.confidence, headers: needsConfirmation ? colInfo.headers : undefined, needs_confirmation: needsConfirmation, tcs: normalized.tcs.map((t) => t.id), modules: [...new Set(normalized.tcs.map((t) => t.module).filter(Boolean))], tabs, credential_columns: colInfo.credential_columns, tcs_file: join(outDir, "tcs.json") };

  // ── live-walk readiness (probe --check; no browser, no value) ──────────
  const liveAllowed = !opts["no-live"] && ((product as any).live_walk?.enabled ?? d.live_walk?.enabled ?? true);
  const mutation = opts["no-mutation"] ? false : ((product as any).mutation ?? d.mutation ?? true);
  let live: Record<string, unknown> = { allowed: liveAllowed, ready: false, missing: ["live walk disabled"], spec: null };
  if (liveAllowed) {
    live = liveReadiness({ product, sheetPath, tcTab: tab, tabs, credentialColumns: colInfo.credential_columns as CredentialSet[], firstTc: normalized.tcs[0]!.id, outDir });
    if (!(live as any).ready) warnings.push(`live locator capture is NOT ready: ${((live as any).missing as string[]).join("; ")} — generation runs with live walk off; name it in the report`);
  }
  out.live = live;
  out.settings = { live_walk: liveAllowed && (live as any).ready, mutation, branch_prefix: prefix, pr_auto_create: d.pr?.auto_create ?? true };
  out.credential_source = credentialSource(product, sheetPath, tab, colInfo.credential_columns as CredentialSet[], tabs);

  // ── API steps: which TCs need them, and what grounds the endpoints ────
  const apiCfg: ApiConfig = (product as { api?: ApiConfig }).api ?? {};
  const kinds = Object.fromEntries(normalized.tcs.map((t) => [t.id, apiKind(t as Parameters<typeof apiKind>[0])]));
  const apiTcs = Object.entries(kinds).filter(([, k]) => k !== "ui").map(([id]) => id);
  const specArg = str("api-spec");
  const specPaths = (specArg ? specArg.split(",") : Array.isArray(apiCfg.spec) ? apiCfg.spec : apiCfg.spec ? [apiCfg.spec] : []).map((p) => resolve(p.trim())).filter(Boolean);
  let apiSpecFile: string | null = null;
  if (specPaths.length) {
    const missingSpec = specPaths.filter((p) => !existsSync(p));
    if (missingSpec.length) fail("api-spec", `no such file: ${missingSpec.join(", ")}`);
    const manifest = extractAll(specPaths, join(outDir, "api-spec"));
    const texts = manifest.filter((m) => m.text_file).map((m) => readFileSync(m.text_file!, "utf8"));
    for (const m of manifest.filter((m) => m.status !== "ok")) warnings.push(`API spec ${basename(m.file)}: ${m.status} — ${m.note}`);
    if (!texts.length) fail("api-spec", "none of the API spec files could be read");
    let text = texts.join("\n\n");
    if (Buffer.byteLength(text) > 60_000) { text = text.slice(0, 60_000) + "\n\n(truncated — read the full text under api-spec/ for endpoints not listed here)"; warnings.push("API spec summary truncated to 60 KB in the brief"); }
    apiSpecFile = join(outDir, "api-spec.md");
    writeFileSync(apiSpecFile, text);
  }
  const apiClients = apiTcs.length || apiSpecFile
    ? git(repo, ["ls-files"]).stdout.split("\n").filter((f) => /\.(ts|js)$/.test(f) && !/node_modules|\.spec\.|\.test\./.test(f) && /(^|\/)(api|apis|services|clients?)\/|\.api\.ts$|api-?client/i.test(f)).slice(0, 40)
    : [];
  if (apiTcs.length && !apiSpecFile && !apiClients.length) warnings.push(`${apiTcs.length} TC(s) have API steps (${apiTcs.join(", ")}) but there is no API spec (--api-spec or product api.spec) and no API client in the repo — endpoints the TC text does not spell out will be TODO-ENDPOINT-NOT-VERIFIED`);
  if (apiTcs.length) ok("api", `${apiTcs.length} TC(s) with API steps (${apiTcs.map((id) => `${id}=${kinds[id]}`).join(", ")}); spec ${apiSpecFile ? "extracted" : "none"}; ${apiClients.length} API client file(s) in the repo`);
  out.api = { kinds, tcs: apiTcs, spec: apiSpecFile, clients: apiClients, base_url_key: apiCfg.base_url_key ?? null, auth: apiCfg.auth ?? null };

  // ── file uploads: which TCs upload which files, found or not ──────────
  const files = filesDirOf(product);
  const tdRows = testDataRows(sheetPath, tab, normalized.tcs.map((t) => t.id), colInfo.columns ?? {});
  const uploads: Record<string, UploadRef[]> = {};
  for (const t of normalized.tcs) {
    const ups = uploadsIn({ ...(((t as { extra?: Record<string, string> }).extra) ?? {}), ...(tdRows.get(t.id) ?? {}) }, files.dir);
    if (ups.length) uploads[t.id] = ups;
  }
  const upList = Object.values(uploads).flat();
  const missingFiles = [...new Set(upList.filter((u) => !u.generated && !u.path).map((u) => u.name))];
  if (missingFiles.length) warnings.push(`upload file(s) not in the files folder (${files.dir}): ${missingFiles.join(", ")} — those steps are emitted BLOCKED until the files are committed there`);
  if (upList.length) ok("uploads", `${Object.keys(uploads).length} TC(s) upload ${upList.length} file(s); files folder ${files.dir ? relative(repo, files.dir) || "." : "—"}${files.exists ? "" : " (does not exist yet)"}`);
  out.uploads = { dir: files.dir, rel: files.dir ? relative(repo, files.dir) : null, exists: files.exists, tcs: uploads };

  // ── the writer's brief ────────────────────────────────────────────────
  const brief = writerBrief({ uploads: out.uploads as UploadBrief, api: out.api as ApiBrief, login: describeLogin(product.login), key, repo, base: baseRef, branch, index: indexFile, kb: kbInfo, tcs: normalized.tcs, tcsFile: join(outDir, "tcs.json"), sheet: sheetPath, tab, tabs, live: live as any, mutation, note: product.note ?? "", columns: colInfo.columns, probeSpec: (live as any).spec, map: product.sheet ?? null, outDir });
  writeFileSync(join(outDir, "brief.md"), brief);
  out.files = { out: outDir, brief: join(outDir, "brief.md"), tcs: join(outDir, "tcs.json"), kb_brief: kb ? join(outDir, "kb-brief.md") : null, index: indexFile, preflight: join(outDir, "preflight.json") };
  out.ready = true;
  writeFileSync(join(outDir, "preflight.json"), JSON.stringify(out, null, 1));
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

interface ApiBrief {
  kinds: Record<string, string>;
  tcs: string[];
  spec: string | null;
  clients: string[];
  base_url_key: string | null;
  auth: ApiConfig["auth"] | null;
}

interface UploadBrief {
  dir: string | null;
  rel: string | null;
  exists: boolean;
  tcs: Record<string, UploadRef[]>;
}

function writerBrief(b: {
  uploads: UploadBrief;
  api: ApiBrief;
  login: string;
  key: string; repo: string; base: string; branch: string; index: string; kb: Record<string, unknown>; tcs: { id: string; title?: string; module?: string }[]; tcsFile: string;
  sheet: string; tab: string | null; tabs: { name: string; kind: string; credential_roles: string[] }[]; live: { allowed: boolean; ready: boolean; missing: string[]; spec: string | null; source?: string | null };
  mutation: boolean; note: string; columns: Record<string, string>; probeSpec: string | null; map: unknown; outDir: string;
}): string {
  const tdTab = b.tabs.find((t) => t.kind === "test-data");
  const vpTab = b.tabs.find((t) => t.kind === "verification-points");
  return `# AI Lens script-gen — writer brief · product \`${b.key}\` · ${today()}

These are your reads. **Do not re-derive any of them**: no re-indexing, no KB
entry reads, no base-branch detection, no bulk reads of specs or page objects.

## Target repo

- path: \`${b.repo}\`
- work branch **already checked out**: \`${b.branch}\` (from \`${b.base}\`) — never create or switch branches; commit by explicit path; do not push
- reuse index (built on this tree): \`${b.index}\`
  - \`node tools/build-pageobject-index.ts ${b.repo} --find "<words>"\` · \`--exists "<Class.method>"\` · \`--same-actions "<Class.method>"\`
  - rebuild (\`node tools/build-pageobject-index.ts ${b.repo}\`) only after you add methods, then \`--same-actions\` on each new one
- read ONE exemplar spec in the nearest area and the page objects it uses (\`sed -n 'A,Bp'\` for known ranges); open a whole file only to mirror or edit it
${b.note ? `- product note: ${b.note}\n` : ""}
## Test cases — \`${b.tcsFile}\` (compact JSON, ${b.tcs.length} TC${b.tcs.length === 1 ? "" : "s"})

${b.tcs.map((t) => `- ${t.id}${t.title ? `: ${t.title}` : ""}${t.module ? ` (${t.module})` : ""}`).join("\n")}

Sheet columns: ${Object.entries(b.columns).map(([r, h]) => `${r} = "${h}"`).join(", ")} — name the headers when you report a gap.
${tdTab ? `Test-data tab: \`${tdTab.name}\` — its headers are the binding test-data key names (credential columns${tdTab.credential_roles.length ? `: roles ${tdTab.credential_roles.join(", ")}` : ""} never reach a repo file).` : "No separate test-data tab: \`extra\` on each TC holds its data columns verbatim."}
${vpTab ? `Verification-point tab: \`${vpTab.name}\` — VP names verbatim, one recorded VP per row.` : "No verification-point tab: asserted mode, names from the expected results."}

## Knowledge base

${b.kb.path ? `- repo: \`${b.kb.path}\` (${b.kb.format}); \`KB_BASE\` = \`${b.kb.head}\`
- your KB read: \`${b.kb.brief}\` — the brief IS the read; deeper only via \`node tools/kb-brief.ts --kb ${b.kb.path} --section <entry> "<heading>"\` or \`--locator "<label>"\`
${Array.isArray(b.kb.missing) && (b.kb.missing as string[]).length ? `- screens with NO KB entry: ${(b.kb.missing as string[]).join(", ")} — the caller decided whether to walk them first; a locator you need from them is live-captured (below) or an honest TODO\n` : ""}- lint before any KB commit: \`node tools/kb-lint.ts ${b.kb.path} --since ${b.kb.head}\`; commit by explicit path; do not push` : "- no KB configured for this product"}

${Object.keys(b.uploads.tcs).length ? `## File uploads — files folder \`${b.uploads.rel ?? b.uploads.dir ?? "?"}\`${b.uploads.exists ? "" : " (does not exist yet — create it when you add the helper)"}

Follow your agent file's "File uploads" section. Per TC (file NAME → status):
${Object.entries(b.uploads.tcs).map(([id, ups]) => `- ${id}: ${ups.map((u) => `${u.column} = \`${u.name}\` — ${u.generated ? "generate it in the test" : u.path ? "in the folder" : "**MISSING** — emit the step BLOCKED"}`).join("; ")}`).join("\n")}

` : ""}## Sign-in — ${b.login}

How the app under test signs in, by source NAME (values never reach you). The
generated tests sign in through the repo's own login helper; follow your agent
file's "Sign-in" section when this is not a username + password form.

## Live locator capture — ${b.live.allowed ? (b.live.ready ? "READY" : "NOT READY") : "OFF"}

${b.live.allowed && b.live.ready
    ? `Use \`node tools/probe.ts <spec.json>\`: copy \`${b.probeSpec}\` (its \`credentials\` block resolves the login by NAME from the ${b.live.source}; never put a credential or URL in the spec), add \`start\`, \`actions\` and \`probes\`, run it, read the counts. Every selector you emit is \`count: 1\` on the live DOM, or a \`// TODO-LOCATOR-NOT-VERIFIED\`. Never use the MCP browser for an authenticated session. Mutation: ${b.mutation ? "permitted (disposable environment) — walk to Submit when a post-submit screen is needed" : "NOT permitted — stop at the submit boundary"}.`
    : `${b.live.allowed ? `Not ready: ${b.live.missing.join("; ")}.` : "Disabled for this run."} Locators come from the index or the KB; anything else is an honest \`// TODO-LOCATOR-NOT-VERIFIED\` + \`// BLOCKED:\` and a named gap in your report — never a guess.`}

${b.api.tcs.length || b.api.spec ? `## API steps — ${b.api.tcs.length} TC(s): ${b.api.tcs.map((id) => `${id} (${b.api.kinds[id]})`).join(", ") || "none detected, spec provided"}

Follow your agent file's "API steps" section. Here:
- endpoint source: ${b.api.spec ? `\`${b.api.spec}\` — methods, paths, required fields, types, enums, limits and response codes; an endpoint is only ever one it lists, one an existing client already calls, or one the TC text spells out` : "no API spec — an endpoint is only one an existing client already calls or one the TC text spells out (method + path); anything else is `// TODO-ENDPOINT-NOT-VERIFIED`"}
- existing API clients (reuse before adding): ${b.api.clients.length ? b.api.clients.map((f) => `\`${f}\``).join(", ") : "none — add one per the agent file's convention"}
- base URL: ${b.api.base_url_key ? `env var \`${b.api.base_url_key}\` (NAME only — read it through the repo's config/credential helper)` : "the repo's own config (Playwright \`use.baseURL\`); never a literal host"}
- auth: ${apiAuthText(b.api.auth)}

` : ""}## Finish

Close each TC out before the next (emit → typecheck + \`npx playwright test --list\` → commit by path).
Return per-TC status (GENERATED / PARTIAL — gaps / BLOCKED — reason), files, new methods, locator provenance counts (reused / KB / live / TODO), endpoint provenance for API steps (client / spec / TC text / TODO), DRIFT and BLOCKED notes, VP-name typos, a timing line. Nothing runs after you stop.
`;
}
