/**
 * support.ts — shared pieces of the orchestration tools (NOT a CLI).
 *
 * `explore-preflight` / `explore-verify`, `scriptgen-preflight` /
 * `scriptgen-verify` and `scriptrun-preflight` / `scriptrun-verify` each
 * fold a dozen orchestrator steps into one process.
 * What they share — config resolution, bounded git calls, spawning the other
 * helpers, CSV quoting — lives here once. Everything is deterministic and
 * never prints a credential value: the only credential-bearing path this
 * module touches is handed to login-fill.ts, which owns that contract.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AiLensConfig, ApiAuth, CredentialSet, ProductConfig } from "./types.ts";

export const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
export const toolPath = (name: string): string => join(TOOLS_DIR, `${name}.ts`);

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export class PreflightError extends Error {
  readonly check: string;
  constructor(check: string, message: string) {
    super(message);
    this.check = check;
  }
}

// ── argv ───────────────────────────────────────────────────────────────────
export function parseArgv(
  argv: string[],
  withValue: string[],
): { opts: Record<string, string | true>; positional: string[] } {
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  const wv = new Set(withValue);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (wv.has(a)) {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = argv[++i]!;
    } else if (a.startsWith("--")) opts[a.slice(2)] = true;
    else positional.push(a);
  }
  return { opts, positional };
}

// ── config ─────────────────────────────────────────────────────────────────
/** `${VAR}` in any string value resolves from the environment (unset → kept). */
export const expandEnv = (s: string): string =>
  s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => process.env[k] ?? m);

function expandDeep<T>(v: T): T {
  if (typeof v === "string") return expandEnv(v) as T;
  if (Array.isArray(v)) return v.map(expandDeep) as T;
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandDeep(x)])) as T;
  return v;
}

export function configCandidates(explicit?: string | null): string[] {
  return [
    explicit ?? null,
    process.env.AI_LENS_CONFIG ?? null,
    resolve(".ai-lens/config.json"),
    join(homedir(), ".ai-lens", "config.json"),
  ].filter((p): p is string => !!p);
}

export function loadConfig(explicit?: string | null): { path: string; config: AiLensConfig } {
  for (const p of configCandidates(explicit)) {
    if (!existsSync(p)) continue;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return { path: p, config: expandDeep(raw) as AiLensConfig };
  }
  throw new PreflightError(
    "config",
    "no config found (looked at $AI_LENS_CONFIG, ./.ai-lens/config.json, ~/.ai-lens/config.json) — run /setup",
  );
}

export function pickProduct(
  config: AiLensConfig,
  key: string | null,
): { key: string; product: ProductConfig } {
  const keys = Object.keys(config.products ?? {});
  if (!keys.length) throw new PreflightError("product", "the config has no products — run /setup");
  if (key) {
    const p = config.products[key];
    if (!p) throw new PreflightError("product", `no product "${key}" in the config (have: ${keys.join(", ")})`);
    return { key, product: p };
  }
  if (keys.length === 1) return { key: keys[0]!, product: config.products[keys[0]!]! };
  throw new PreflightError("product", `--product is required: the config has ${keys.length} products (${keys.join(", ")})`);
}

export const automationRepoOf = (p: ProductConfig): string | undefined =>
  p.automation_repo ?? p.target_repo;

// ── processes ──────────────────────────────────────────────────────────────
export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function sh(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string } = {},
): Run {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
    env: { ...process.env, ...(opts.env ?? {}) },
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    timedOut: r.error?.name === "Error" && /ETIMEDOUT|timed out/i.test(String(r.error)) || (r.signal === "SIGTERM" && r.status === null),
  };
}

/** Run one of the sibling helpers with the current Node. */
export const runTool = (name: string, args: string[], opts: Parameters<typeof sh>[2] = {}): Run =>
  sh(process.execPath, [toolPath(name), ...args], opts);

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=8",
};

export const git = (repo: string, args: string[], timeoutMs = 60_000): Run =>
  sh("git", ["-C", repo, ...args], { timeoutMs, env: GIT_ENV });

export const isGitRepo = (dir: string): boolean =>
  existsSync(dir) && git(dir, ["rev-parse", "--is-inside-work-tree"], 10_000).stdout.trim() === "true";

export const gitHead = (repo: string): string | null => {
  const r = git(repo, ["rev-parse", "HEAD"], 10_000);
  return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * Push HEAD to the branch it tracks. NOT `push origin HEAD`: that pushes to a
 * remote branch NAMED like the local one, so a clone whose branch is not named
 * like its upstream (git's `master` default against a KB on `main`) quietly
 * creates `origin/master` and the KB's `main` never moves. Found by CI on
 * git 2.56, hidden locally by Apple git's `main` default. No upstream
 * configured → the old form, as the only thing left to try.
 */
export function gitPushUpstream(repo: string, timeoutMs = 90_000): Run & { target: string } {
  const branch = git(repo, ["symbolic-ref", "--short", "-q", "HEAD"], 10_000).stdout.trim();
  const remote = branch ? git(repo, ["config", "--get", `branch.${branch}.remote`], 10_000).stdout.trim() : "";
  const merge = branch ? git(repo, ["config", "--get", `branch.${branch}.merge`], 10_000).stdout.trim() : "";
  const tracked = remote && /^refs\/heads\/.+/.test(merge);
  const r = git(repo, tracked ? ["push", remote, `HEAD:${merge}`] : ["push", "origin", "HEAD"], timeoutMs);
  return { ...r, target: tracked ? `${remote}/${merge.slice("refs/heads/".length)}` : "origin/HEAD" };
}

export const gitDirty = (repo: string): string[] =>
  git(repo, ["status", "--porcelain"], 10_000)
    .stdout.split("\n")
    .filter(Boolean);

export const gitRemote = (repo: string): string | null => {
  const r = git(repo, ["remote", "get-url", "origin"], 10_000);
  return r.status === 0 ? r.stdout.trim() : null;
};

/** Bounded reachability probe: an unreachable VPN host fails here, not at push time. */
export function gitReachable(repo: string, timeoutMs = 15_000): { ok: boolean; detail: string } {
  if (!gitRemote(repo)) return { ok: false, detail: "no origin remote" };
  const r = git(repo, ["ls-remote", "--heads", "origin"], timeoutMs);
  if (r.timedOut) return { ok: false, detail: `ls-remote exceeded ${timeoutMs / 1000}s (VPN down?)` };
  return r.status === 0
    ? { ok: true, detail: "origin reachable" }
    : { ok: false, detail: r.stderr.trim().split("\n")[0] ?? "ls-remote failed" };
}

export type KbLayout = "okf" | "legacy" | "empty";
export function kbLayout(dir: string): KbLayout {
  if (existsSync(join(dir, "index.md")) && /^entries:/m.test(readFileSync(join(dir, "index.md"), "utf8"))) return "okf";
  if (existsSync(join(dir, "screens")) || existsSync(join(dir, "product-notes.md"))) return "legacy";
  return existsSync(join(dir, "index.md")) ? "okf" : "empty";
}

// ── CSV ────────────────────────────────────────────────────────────────────
export const csvCell = (v: unknown): string => {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const csvLine = (cells: unknown[]): string => cells.map(csvCell).join(",");

export const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "run";

export const stamp = (): string => new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
export const today = (): string => new Date().toISOString().slice(0, 10);

export const chunk = <T>(xs: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
};

// ── automation repo ────────────────────────────────────────────────────────
export const firstLine = (t: string): string => t.trim().split("\n")[0] ?? "";

/** Keep the reuse index out of `git status`, locally (.git/info/exclude). */
export function excludeIndex(repo: string): void {
  const exclude = join(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim(), "info", "exclude");
  const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (cur.split("\n").includes(".index/")) return;
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, (existsSync(exclude) ? cur.replace(/\n?$/, "\n") : "") + ".index/\n");
}

export type GitHost = "github" | "gitlab" | "unknown" | "none";
export function gitHostOf(remote: string | null, known?: Record<string, "github" | "gitlab">): GitHost {
  if (!remote) return "none";
  if (/github/i.test(remote)) return "github";
  if (/gitlab/i.test(remote)) return "gitlab";
  if (!known) return "unknown";
  try {
    return known[new URL(remote.replace(/^git@([^:]+):/, "ssh://$1/")).hostname] ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** `owner/name` from a GitHub remote, so `gh` never falls back to a fork's parent. */
export const githubSlug = (remote: string | null): string | null =>
  remote ? (/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote)?.[1] ?? null) : null;

/** The base branch: explicit/configured, else the remote's HEAD. Never assumed. */
export function resolveBase(repo: string, configured: string | null, hasRemote: boolean): string | null {
  if (configured) return configured;
  if (!hasRemote) return null;
  const sym = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (sym.status === 0) return sym.stdout.trim().replace(/^origin\//, "");
  const rs = git(repo, ["remote", "show", "origin"], 30_000);
  return /HEAD branch: (\S+)/.exec(rs.stdout)?.[1] ?? null;
}

/** The open PR/MR for a branch. null = none open; {error} = could not ask. */
export function findPr(repo: string, host: GitHost, branch: string, remote: string | null): { number: number; url: string } | { error: string } | null {
  if (host === "github") {
    const slugArg = githubSlug(remote);
    const r = sh("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url", "--limit", "1", ...(slugArg ? ["--repo", slugArg] : [])], { cwd: repo, timeoutMs: 30_000 });
    if (r.status === null) return { error: "gh is not installed" };
    if (r.status !== 0) return { error: `gh: ${firstLine(r.stderr)}` };
    const pr = (JSON.parse(r.stdout || "[]") as { number: number; url: string }[])[0];
    return pr ? { number: pr.number, url: pr.url } : null;
  }
  if (host === "gitlab") {
    const r = sh("glab", ["mr", "list", "--source-branch", branch, "--output", "json"], { cwd: repo, timeoutMs: 30_000 });
    if (r.status === null) return { error: "glab is not installed" };
    if (r.status !== 0) return { error: `glab: ${firstLine(r.stderr)}` };
    const mr = (JSON.parse(r.stdout || "[]") as { iid: number; web_url: string }[])[0];
    return mr ? { number: mr.iid, url: mr.web_url } : null;
  }
  return { error: `no PR/MR lookup for a ${host} remote` };
}

// ── sheet tabs (names and kinds only — never a value) ──────────────────────
export interface TabInfo {
  name: string;
  kind: "test-cases" | "test-data" | "verification-points" | "other" | "unreadable";
  credential_roles: string[];
}

/** What each workbook tab holds: test cases, test data, verification points. */
export function classifyTabs(sheetPath: string, tcTab: string | null): TabInfo[] {
  if (!/\.xlsx$/i.test(sheetPath)) return [];
  const list = runTool("parse-sheet", [sheetPath, "--list-tabs"]);
  if (list.status !== 0) return [];
  const tabs: TabInfo[] = [];
  for (const t of JSON.parse(list.stdout).tabs as string[]) {
    if (t === tcTab) { tabs.push({ name: t, kind: "test-cases", credential_roles: [] }); continue; }
    const c = runTool("parse-sheet", [sheetPath, t, "--columns"]);
    if (c.status !== 0) { tabs.push({ name: t, kind: "unreadable", credential_roles: [] }); continue; }
    const ci = JSON.parse(c.stdout);
    const headers: string[] = ci.headers ?? [];
    const creds = (ci.credential_columns as CredentialSet[]).filter((x) => x.user && x.password).map((x) => x.role);
    const kind: TabInfo["kind"] = /\bvp\b|verification/i.test(t) || headers.some((h) => /verification|expected value|vp name/i.test(h)) ? "verification-points" : creds.length || /\btd\b|test ?data/i.test(t) ? "test-data" : ci.confidence === "high" ? "test-cases" : "other";
    tabs.push({ name: t, kind, credential_roles: creds });
  }
  return tabs;
}

/** Verification-point names from a VP tab — the only names a fix may rename to. */
export function vpNames(sheetPath: string, vpTab: string): string[] {
  const r = runTool("parse-sheet", [sheetPath, vpTab]);
  if (r.status !== 0) return [];
  const raw = JSON.parse(r.stdout) as { headers: string[]; rows: Record<string, string>[] };
  const col = raw.headers.find((h) => /verification point|vp name|^vp$/i.test(h)) ?? raw.headers.find((h) => /verification/i.test(h) && !/expected/i.test(h));
  return col ? [...new Set(raw.rows.map((row) => String(row[col] ?? "").trim()).filter(Boolean))] : [];
}

/** Where a secret scan finds the credential values to look for (names only here). */
export function credentialSource(product: ProductConfig, sheetPath: string | null, tcTab: string | null, credentialColumns: CredentialSet[], tabs: TabInfo[]): { sheet: string | null; tab: string | null; map: Record<string, unknown> | null; env_file: string | null } {
  const scanTab = tabs.find((t) => t.kind === "test-data")?.name ?? tcTab;
  const sameTab = scanTab === tcTab;
  const scanMap = product.sheet ? { ...(sameTab && product.sheet.header_row ? { header_row: product.sheet.header_row } : {}), ...(product.sheet.credentials?.length ? { credentials: product.sheet.credentials } : {}) } : null;
  const sheetHasCreds = !!sheetPath && (credentialColumns.some((x) => x.user && x.password) || tabs.some((t) => t.credential_roles.length));
  return { sheet: sheetHasCreds ? sheetPath : null, tab: sheetHasCreds ? scanTab : null, map: scanMap && Object.keys(scanMap).length ? scanMap : null, env_file: product.credentials?.env_file ? resolve(product.credentials.env_file) : null };
}

/** Live-probe readiness via `probe --check`: login resolvable by NAME, Playwright present — no browser, no value. */
export function liveReadiness(a: { product: ProductConfig; sheetPath: string; tcTab: string | null; tabs: TabInfo[]; credentialColumns: CredentialSet[]; firstTc: string; outDir: string }): { allowed: true; ready: boolean; missing: string[]; spec: string | null; source?: string | null } {
  const { product } = a;
  const tdTab = a.tabs.find((t) => t.kind === "test-data")?.name ?? null;
  const sets = a.credentialColumns.filter((x) => x.user && x.password);
  const env = product.credentials?.env_file ? { env: { file: resolve(product.credentials.env_file), url_key: product.credentials.url_key, user_key: product.credentials.user_key, pass_key: product.credentials.pass_key } } : null;
  // The sheet profile's `columns` describe the TC tab: on a separate test-data
  // tab only its credential overrides apply (a TC-tab column name there makes
  // the probe report a mapping error and live probes never become ready).
  if (product.login) {
    // A login block (auth.ts) — stages, or no login at all — drives the probe;
    // its sheet: sources read this TC's test-data row, env: and totp: sources
    // the product's env file.
    const spec = { plan: product.login, ...(a.sheetPath ? { sheet: { file: a.sheetPath, tab: tdTab ?? a.tcTab, tc: a.firstTc } } : {}), ...(product.credentials?.env_file ? { env: { file: resolve(product.credentials.env_file), url_key: product.credentials.url_key } } : {}) };
    const specFile = join(a.outDir, "probe-check.json");
    writeFileSync(specFile, JSON.stringify({ credentials: spec, files_dir: filesDirOf(product).dir ?? undefined, playwright: join(process.env.HOME ?? "", ".ai-lens", "walker", "node_modules", "playwright") }, null, 1));
    const chk = runTool("probe", [specFile, "--check"], { timeoutMs: 60_000 });
    let parsed: { ready?: boolean; missing?: string[]; login_source?: string } | null = null;
    try { parsed = JSON.parse(chk.stdout); } catch { /* reported below */ }
    return { allowed: true, ready: parsed?.ready === true, missing: parsed?.missing ?? [firstLine(chk.stderr) || "probe --check failed"], spec: specFile, source: parsed?.login_source ?? null };
  }
  const probeTab = tdTab ?? a.tcTab;
  const probeMap = !product.sheet ? null : probeTab === a.tcTab ? product.sheet : product.sheet.credentials?.length ? { credentials: product.sheet.credentials } : null;
  const credSpec = sets.length || tdTab ? { sheet: { file: a.sheetPath, tab: probeTab, tc: a.firstTc, ...(probeMap ? { map: probeMap } : {}) }, ...(env ?? {}) } : env;
  if (!credSpec) return { allowed: true, ready: false, missing: ["no credential source: the sheet has no credential columns and the product has no `credentials` entry"], spec: null };
  const specFile = join(a.outDir, "probe-check.json");
  writeFileSync(specFile, JSON.stringify({ credentials: credSpec, files_dir: filesDirOf(product).dir ?? undefined, playwright: join(process.env.HOME ?? "", ".ai-lens", "walker", "node_modules", "playwright") }, null, 1));
  const chk = runTool("probe", [specFile, "--check"], { timeoutMs: 60_000 });
  let parsed: { ready?: boolean; missing?: string[]; login_source?: string } | null = null;
  try { parsed = JSON.parse(chk.stdout); } catch { /* reported below */ }
  return { allowed: true, ready: parsed?.ready === true, missing: parsed?.missing ?? [firstLine(chk.stderr) || "probe --check failed"], spec: specFile, source: parsed?.login_source ?? null };
}

/** The repo's typecheck and `playwright test --list` over some specs. */
export function staticChecks(repo: string, specFiles: string[]): { typecheck: string; list: string; listed: string[]; failures: string[]; skipped: string | null } {
  if (!existsSync(join(repo, "node_modules"))) return { typecheck: "skipped", list: "skipped", listed: [], failures: [], skipped: "node_modules missing — typecheck and `playwright test --list` skipped; run `npm ci` in the automation repo" };
  const failures: string[] = [];
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const tc = pkg.scripts?.typecheck ? sh("npm", ["run", "-s", "typecheck"], { cwd: repo, timeoutMs: 240_000 }) : sh("npx", ["tsc", "--noEmit"], { cwd: repo, timeoutMs: 240_000 });
  const typecheck = tc.status === 0 ? "ok" : `FAILED: ${(tc.stdout + tc.stderr).trim().split("\n").filter((l) => /error TS/.test(l)).slice(0, 5).join(" | ") || (tc.stdout + tc.stderr).trim().split("\n").slice(-3).join(" | ")}`;
  if (tc.status !== 0) failures.push(`typecheck ${typecheck}`);
  const ls = sh("npx", ["playwright", "test", "--list", "--reporter=list", ...specFiles], { cwd: repo, timeoutMs: 240_000 });
  const lines = ls.stdout.split("\n").filter((l) => /›/.test(l));
  const list = ls.status === 0 ? `ok (${lines.length} test(s) listed)` : `FAILED: ${(ls.stdout + ls.stderr).trim().split("\n").filter((l) => /Error|error/.test(l)).slice(0, 4).join(" | ") || (ls.stderr || ls.stdout).trim().split("\n").slice(-3).join(" | ")}`;
  if (ls.status !== 0) failures.push(`playwright test --list ${list}`);
  return { typecheck, list, listed: lines.map((l) => l.replace(/^\s*(\[[^\]]+\]\s*)?›\s*/, "").trim()).slice(0, 100), failures, skipped: null };
}

/**
 * A test's TC id: an `@TCID:<id>` tag, else the first id-shaped token in its
 * title. The same rule as summarize-results.ts, so a run's report rows and
 * the scope agree on which test is which TC.
 */
export function tcIdFrom(tags: string[], name: string): string | null {
  for (const t of tags) {
    const m = /^@?TCID:([^:\s]+)/i.exec(t);
    if (m) return m[1]!;
  }
  return /(?<![A-Za-z0-9])([A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+)(?![a-z0-9])/.exec(name)?.[1] ?? null;
}

/** RFC 4180: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

// ── API steps in test cases (script-gen) ─────────────────────────────────
export interface TcLike {
  title?: string;
  steps?: { action?: string; expected?: string }[];
  expected?: string[];
  extra?: Record<string, string>;
}

const API_STEP = /\b(GET|POST|PUT|PATCH|DELETE|HEAD)\s+\/\S*|\b(api|endpoint|rest call|http status|status code|response (body|code|payload)|request (body|payload)|json payload|bearer token)\b/i;
const UI_STEP = /\b(click|tap|open the|navigate|enter|type|select|check the box|screen|page|button|field|tab|menu|link|sign in|log ?in|dialog)\b/i;

/** ui (no API step), api (API steps only) or hybrid (API steps inside a UI flow). */
export function apiKind(t: TcLike): "ui" | "api" | "hybrid" {
  const extra = Object.values(t.extra ?? {}).join(" ");
  const steps = (t.steps ?? []).map((s) => `${s.action ?? ""} ${s.expected ?? ""}`);
  const flagged = /^\s*api\s*$/i.test(t.extra?.Automation ?? "") || /^\s*api\s*$/i.test(t.extra?.Type ?? "");
  const apiSteps = steps.filter((s) => API_STEP.test(s)).length;
  const uiSteps = steps.filter((s) => !API_STEP.test(s) && UI_STEP.test(s)).length;
  if (!apiSteps && !flagged && !API_STEP.test(`${t.title ?? ""} ${extra}`)) return "ui";
  return uiSteps ? "hybrid" : "api";
}


/** The API auth, in words, by env-var NAME. */
export function apiAuthText(a: ApiAuth | null | undefined): string {
  if (!a) return "not configured — hybrid steps reuse the signed-in browser session (`page.request`); an API-only TC that needs auth is BLOCKED with the gap named";
  const k = (n?: string) => (n ? `\`${n}\`` : "?");
  switch (a.kind) {
    case "none": return "none — the API is open";
    case "bearer": return `bearer token from env var ${k(a.token_key)}`;
    case "basic": return `basic auth, user and password from env vars ${k(a.user_key)} / ${k(a.pass_key)}`;
    case "api-key":
    case "header": return `API key from env var ${k(a.token_key)}, sent as ${a.query ? `query parameter \`${a.query}\`` : `header \`${a.header ?? "x-api-key"}\``}`;
    case "oauth2-client-credentials": return `OAuth2 client credentials: POST ${a.token_url ? `\`${a.token_url}\`` : `the URL in env var ${k(a.token_url_key)}`} with client id/secret from env vars ${k(a.client_id_key)} / ${k(a.client_secret_key)}${a.scope ? `, scope \`${a.scope}\`` : ""}; fetch the token once per worker and send it as a bearer token`;
    case "headers": return `headers: ${Object.entries(a.headers ?? {}).map(([h, e]) => `\`${h}\` ← env var \`${e}\``).join(", ") || "none listed"}`;
    case "session": return "the signed-in browser session — `page.request` after the UI sign-in";
    default: return `${String((a as { kind: string }).kind)} (unknown kind — treat as a gap)`;
  }
}


// ── file uploads ────────────────────────────────────────────────────────────
/** The folder upload steps take their files from (absolute), and whether it exists. */
export function filesDirOf(p: ProductConfig): { dir: string | null; exists: boolean } {
  const repo = automationRepoOf(p);
  const raw = p.files_dir ?? "test-data/files";
  const dir = /^([A-Za-z]:[\\/]|\/)/.test(raw) ? raw : repo ? join(resolve(repo), raw) : null;
  return { dir, exists: !!dir && existsSync(dir) };
}

/** A test-data column that names a file to upload: "Upload File", "Attachment", "Document", "Invoice PDF", … */
export const UPLOAD_COLUMN = /\b(file|files|upload|attachment|attachments|document|image|photo|pdf|csv|xlsx?|docx?)\b/i;

export interface UploadRef {
  column: string;
  name: string;
  /** absolute path when the file is in the files folder */
  path: string | null;
  /** a "{generated …}" reference: the test makes the file itself */
  generated: boolean;
}

/**
 * Files a test case's data names for upload. Several names in one cell are
 * separated by ";" or ",". A value in braces ("{generated: PDF of 10 MB + 1
 * byte}") is a file the test generates — never looked up.
 */
export function uploadsIn(values: Record<string, string>, dir: string | null): UploadRef[] {
  const out: UploadRef[] = [];
  for (const [column, raw] of Object.entries(values)) {
    if (!UPLOAD_COLUMN.test(column)) continue;
    const v = String(raw ?? "").trim();
    if (!v) continue;
    if (/^\{[^{}]+\}$/.test(v)) {
      out.push({ column, name: v, path: null, generated: true });
      continue;
    }
    for (const name of v.split(/\s*[;,]\s*/).filter(Boolean)) {
      if (!/\.[a-z0-9]{1,8}$/i.test(name)) continue; // a value, not a file name
      const p = dir ? join(dir, name) : null;
      out.push({ column, name, path: p && existsSync(p) ? p : null, generated: false });
    }
  }
  return out;
}

/**
 * Each in-scope TC's row from a separate test-data tab, credential and URL
 * columns stripped by the parser (keyed by the TD tab's id column, else its
 * data-set column matched to the TC tab's). Empty when there is no such tab.
 */
export function testDataRows(sheetPath: string, tcTab: string | null, ids: string[], tcColumns: Record<string, string>): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  const td = classifyTabs(sheetPath, tcTab).find((t) => t.kind === "test-data" && t.name !== tcTab)?.name;
  if (!td) return out;
  const raw = runTool("parse-sheet", [sheetPath, td, "--strip-credentials"]);
  const cols = runTool("parse-sheet", [sheetPath, td, "--columns"]);
  if (raw.status !== 0 || cols.status !== 0) return out;
  const rows = (JSON.parse(raw.stdout) as { rows: Record<string, string>[] }).rows;
  const roles = (JSON.parse(cols.stdout) as { columns: Record<string, string> }).columns ?? {};
  const key = new Map<string, string>();
  if (tcColumns.id && tcColumns.td_id) {
    const tcRaw = runTool("parse-sheet", [sheetPath, ...(tcTab ? [tcTab] : []), "--strip-credentials"]);
    if (tcRaw.status === 0) for (const r of (JSON.parse(tcRaw.stdout) as { rows: Record<string, string>[] }).rows) key.set(String(r[tcColumns.id] ?? ""), String(r[tcColumns.td_id] ?? ""));
  }
  for (const id of ids) {
    const k = key.get(id);
    const row = (roles.id ? rows.find((r) => String(r[roles.id!] ?? "") === id) : undefined) ?? (roles.td_id && k ? rows.find((r) => String(r[roles.td_id!] ?? "") === k) : undefined);
    if (row) out.set(id, Object.fromEntries(Object.entries(row).filter(([c]) => c !== roles.id).map(([c, v]) => [c, String(v ?? "")])));
  }
  return out;
}
