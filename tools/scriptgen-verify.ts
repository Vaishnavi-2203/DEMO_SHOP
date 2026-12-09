#!/usr/bin/env node
/**
 * scriptgen-verify.ts — verify a generated branch and assemble the PR, in ONE
 * process.
 *
 * WHY THIS EXISTS
 * ---------------
 * After the writer returns, /script-gen checks a closed contract: only
 * intended files on the branch, typecheck + `playwright test --list` green,
 * every TODO / BLOCKED marker surfaced, no run narration in comments, one
 * spec per feature area, no credential value in any commit, the KB delta
 * linted and pushed — then derives the run outcome and the PR title/body
 * from the per-TC statuses. Measured on a real Kiro run (2026-11-13): the
 * orchestrator did this by reading the repo file by file (146 reads in one
 * turn) at the main session's full context. It is all mechanical; this tool
 * does it once and prints one JSON the orchestrator acts on.
 *
 * USAGE
 *   node scriptgen-verify.ts --out <preflight out dir>
 *        [--status TC-1=GENERATED,TC-2=PARTIAL,…]   the writer's claims, reconciled with the files
 *        [--notes <file>]                           the writer's DRIFT/BLOCKED/VP notes, verbatim into the PR body
 *        [--no-static] [--push-kb]
 *
 * OUTPUT (stdout, JSON): branch, commits, files, static {typecheck, list},
 * tcs[] {id, status, spec, markers[]}, outcome, pr {title, body_file},
 * noise[], grouping[], kb {…}, findings[] ({level, what}), exit.
 * Exit 0 green (warnings allowed), 1 a FAIL finding, 2 usage.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitDirty, gitHead, gitPushUpstream, parseArgv, runTool, staticChecks } from "./support.ts";

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), ["--out", "--status", "--notes"]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const outDir = typeof opts.out === "string" ? resolve(opts.out) : null;
if (!outDir || !existsSync(join(outDir, "preflight.json"))) {
  console.error("usage: node scriptgen-verify.ts --out <dir written by scriptgen-preflight.ts> [--status TC=STATUS,…] [--notes file] [--no-static] [--push-kb]");
  process.exit(2);
}
const pf = JSON.parse(readFileSync(join(outDir, "preflight.json"), "utf8"));
const repo: string = pf.repo.path;
const base: string = pf.repo.base_ref;
const branch: string = pf.repo.branch;
const ids: string[] = pf.sheet.tcs;
const findings: { level: "FAIL" | "WARN"; what: string }[] = [];
const FAIL = (what: string) => findings.push({ level: "FAIL", what });
const WARN = (what: string) => findings.push({ level: "WARN", what });

// ── 1. branch state ────────────────────────────────────────────────────────
const current = git(repo, ["branch", "--show-current"]).stdout.trim();
if (current !== branch) FAIL(`automation repo is on "${current}", expected the work branch "${branch}"`);
const dirty = gitDirty(repo).filter((l) => !/\s\.index\//.test(l));
if (dirty.length) FAIL(`uncommitted changes on the work branch (${dirty.slice(0, 5).join(", ")}) — the writer must commit by explicit path before finishing`);
const range = `${base}..HEAD`;
const commits = git(repo, ["log", "--format=%h %s", range]).stdout.trim().split("\n").filter(Boolean);
const files = git(repo, ["diff", "--name-only", range]).stdout.trim().split("\n").filter(Boolean);
for (const f of files) if (/^(\.index\/|node_modules\/|reports\/|test-results\/|playwright-report\/)/.test(f)) FAIL(`forbidden path committed: ${f}`);
if (pf.repo.remote && files.includes("PR_BODY.md")) FAIL("PR_BODY.md committed on a branch with a remote — the body goes to the PR, not the tree");
const changedTs = files.filter((f) => /\.ts$/.test(f) && existsSync(join(repo, f)));
const specFiles = changedTs.filter((f) => /\.spec\.ts$/.test(f));

// ── 2. static checks ───────────────────────────────────────────────────────
const stat: Record<string, unknown> = { typecheck: "skipped", list: "skipped" };
if (!opts["no-static"] && commits.length) {
  const sc = staticChecks(repo, specFiles);
  if (sc.skipped) WARN(sc.skipped);
  else {
    Object.assign(stat, { typecheck: sc.typecheck, list: sc.list, listed: sc.listed });
    for (const f of sc.failures) FAIL(f);
  }
}

// ── 3. markers, noise, grouping, per-TC status from the files ──────────────
const NOISE = /verified live|verified \d{4}-|\bKB:|screen-[a-z0-9-]+\.md|this run|probe-|flagged in the run report|convention \(see|run id|chunk \d/i;
const MARK = /TODO-LOCATOR-NOT-VERIFIED|TODO-ENDPOINT-NOT-VERIFIED|\/\/\s*BLOCKED:/;
const markers: { file: string; line: number; text: string }[] = [];
const drift: { file: string; line: number; text: string }[] = [];
const noise: { file: string; line: number; text: string }[] = [];
const secretLiterals: string[] = [];
const localPaths: string[] = [];
const uploadNames = new Map<string, string>();
const literalHosts: string[] = [];
for (const f of changedTs) {
  const lines = readFileSync(join(repo, f), "utf8").split("\n");
  lines.forEach((l, i) => {
    if (MARK.test(l)) markers.push({ file: f, line: i + 1, text: l.trim().slice(0, 160) });
    if (/\/\/\s*DRIFT:/.test(l)) drift.push({ file: f, line: i + 1, text: l.trim().slice(0, 160) });
  });
}
const diff = git(repo, ["diff", `${base}..HEAD`, "--", "*.ts"]).stdout.split("\n");
let curFile = "";
let newLine = 0;
for (const l of diff) {
  if (l.startsWith("+++ ")) { curFile = l.slice(6); continue; }
  const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
  if (h) { newLine = Number(h[1]) - 1; continue; }
  if (l.startsWith("-") || l.startsWith("\\")) continue;
  newLine++;
  if (l.startsWith("+") && /\/\//.test(l) && NOISE.test(l) && !/DRIFT:|BLOCKED:|TODO-LOCATOR|TODO-ENDPOINT/.test(l)) noise.push({ file: curFile, line: newLine, text: l.slice(1).trim().slice(0, 160) });
  // API steps: a credential literal is a FAIL (the secret scan only knows the
  // sheet's and env file's values); a literal host is a WARN (base URL comes
  // from config or an env-var NAME).
  if (l.startsWith("+") && !/^\+\s*(\/\/|\*)/.test(l)) {
    const code = l.slice(1);
    if (/authorization['"]?\s*[:=,]\s*['"`](bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i.test(code) || /(api[_-]?key|x-api-key|access[_-]?token|client[_-]?secret)['"]?\s*[:=,]\s*['"`][A-Za-z0-9._~+/=-]{12,}['"`]/i.test(code)) {
      secretLiterals.push(`${curFile}:${newLine}`);
    }
    if (/['"`]https?:\/\/(?!localhost|127\.0\.0\.1)[a-z0-9.-]+\.[a-z]{2,}/i.test(code) && !/\.config\.|\.env/.test(curFile)) literalHosts.push(`${curFile}:${newLine}`);
    // upload files: never a path on one machine; a named file must be committed
    if (/['"`](\/Users\/|\/home\/|[A-Za-z]:\\{1,2}|~\/)/.test(code)) localPaths.push(`${curFile}:${newLine}`);
    for (const m of code.matchAll(/(?:testFile|setInputFiles|setFiles)\(\s*['"`]([^'"`]+\.[a-z0-9]{1,8})['"`]/gi)) uploadNames.set(m[1]!, `${curFile}:${newLine}`);
  }
}
if (localPaths.length) FAIL(`machine-specific path in emitted code (${localPaths.slice(0, 3).join(", ")}) — upload files resolve through the repo's files helper, relative to the repo`);
{
  const dir = (pf as { uploads?: { dir?: string | null } }).uploads?.dir ?? null;
  const missing = [...uploadNames].filter(([name]) => !(dir && existsSync(join(dir, name))) && !existsSync(join(repo, name)));
  if (missing.length) WARN(`upload file(s) named in emitted code but not in the repo's files folder: ${missing.map(([n, at]) => `${n} (${at})`).join(", ")} — commit them before /script-run`);
}
if (secretLiterals.length) FAIL(`credential literal in emitted code (${secretLiterals.slice(0, 3).join(", ")}) — tokens and keys come from env-var NAMES through the repo's helper; rewrite the commit before pushing`);
if (literalHosts.length) WARN(`literal host in emitted code (${literalHosts.slice(0, 3).join(", ")}) — the base URL belongs in the repo's config or an env-var NAME`);
if (noise.length) FAIL(`comment noise in the diff (${noise.length} line(s)) — run narration is permanent in the tree; send back to strip: ${noise.slice(0, 3).map((n) => `${n.file}:${n.line}`).join(", ")}`);

// per-TC: which spec block holds the id, and the markers inside that block
interface Block { file: string; start: number; end: number; header: string }
const blocks: Block[] = [];
for (const f of specFiles) {
  const lines = readFileSync(join(repo, f), "utf8").split("\n");
  const heads = lines.map((l, i) => (/^\s*test(\.only|\.skip|\.fixme)?\s*\(/.test(l) ? i : -1)).filter((i) => i >= 0);
  heads.forEach((s, k) => blocks.push({ file: f, start: s + 1, end: (heads[k + 1] ?? lines.length) , header: lines.slice(s, Math.min(s + 4, lines.length)).join(" ") }));
  lines.forEach((l, i) => { if (/^\s*test\.skip\s*\(/.test(l)) FAIL(`${f}:${i + 1}: test.skip left in emitted output`); });
}
const claims = new Map<string, string>();
if (typeof opts.status === "string") for (const p of opts.status.split(",")) { const [id, st] = p.split("="); if (id && st) claims.set(id.trim(), st.trim().toUpperCase()); }
const tcs = ids.map((id) => {
  const inBlocks = blocks.filter((b) => b.header.includes(id));
  const anyFile = inBlocks.length ? inBlocks : blocks.filter((b) => readFileSync(join(repo, b.file), "utf8").includes(id));
  const spec = [...new Set(anyFile.map((b) => b.file))];
  const own = inBlocks.length ? inBlocks : [];
  const marks = markers.filter((m) => own.some((b) => b.file === m.file && m.line >= b.start && m.line <= b.end));
  const fileMarks = markers.filter((m) => spec.includes(m.file));
  let status: "GENERATED" | "PARTIAL" | "BLOCKED" = !spec.length ? "BLOCKED" : marks.length || (!own.length && fileMarks.length) ? "PARTIAL" : "GENERATED";
  const claim = claims.get(id);
  if (claim && claim !== status) {
    const rank = { BLOCKED: 0, PARTIAL: 1, GENERATED: 2 } as Record<string, number>;
    if ((rank[claim] ?? -1) > rank[status]) WARN(`${id}: the writer reported ${claim}; the files say ${status} (${!spec.length ? "no spec block carries the id" : `${marks.length || fileMarks.length} marker(s)`}) — status downgraded`);
    else if ((rank[claim] ?? -1) < rank[status]) { WARN(`${id}: the writer reported ${claim} but the spec carries no marker for it — a gap must be named in-suite; kept ${claim}`); status = claim as typeof status; }
  }
  if (spec.length > 1) WARN(`${id}: appears in ${spec.length} spec files (${spec.join(", ")}) — one block per TC`);
  return { id, status, spec: spec[0] ?? null, markers: marks.map((m) => `${m.file}:${m.line} ${m.text}`), drift: drift.filter((d) => own.some((b) => b.file === d.file && d.line >= b.start && d.line <= b.end)).map((d) => `${d.file}:${d.line} ${d.text}`) };
});
// suite grouping: TCs sharing an id-group must share a spec file
const groupOf = (id: string) => id.replace(/[-_ ]?\d+$/i, "") || id;
const grouping: string[] = [];
const byGroup = new Map<string, Set<string>>();
for (const t of tcs) if (t.spec) { const g = groupOf(t.id); if (!byGroup.has(g)) byGroup.set(g, new Set()); byGroup.get(g)!.add(t.spec); }
for (const [g, specs] of byGroup) if (specs.size > 1) { grouping.push(`${g}: ${[...specs].join(", ")}`); WARN(`id-group ${g} is split across ${specs.size} spec files — consolidate before the PR`); }

// ── 4. outcome + PR ─────────────────────────────────────────────────────────
const n = tcs.length;
const gen = tcs.filter((t) => t.status === "GENERATED").length;
const par = tcs.filter((t) => t.status === "PARTIAL").length;
const blk = tcs.filter((t) => t.status === "BLOCKED").length;
const outcome = gen === n ? "FULL_GENERATION" : gen + par > 0 ? "PARTIAL_GENERATION" : "NO_GENERATION";
const module = (pf.sheet.modules?.[0] as string | undefined) ?? groupOf(ids[0] ?? "scripts");
const scope = n === 1 ? ids[0] : `${ids[0]}…${ids[n - 1]} (${n} TCs)`;
const title = outcome === "FULL_GENERATION" ? `feat(${module}): ${scope} — ${n}/${n} scripts fully generated` : outcome === "PARTIAL_GENERATION" ? `feat(${module}): ${scope} — PARTIAL_GENERATION (${gen} full / ${par} partial / ${blk} blocked of ${n})` : `NO_GENERATION: ${scope} — ${blk} blocked of ${n}`;
const notes = typeof opts.notes === "string" && existsSync(opts.notes) ? readFileSync(opts.notes, "utf8").trim() : "";
const body: string[] = [];
body.push(`**${outcome}** — ${gen} GENERATED / ${par} PARTIAL / ${blk} BLOCKED of ${n} in scope. Base: \`${base}\`. Branch: \`${branch}\`.`, "");
body.push("| TC | Status | Spec | Gaps / reason |", "| --- | --- | --- | --- |");
for (const t of tcs) body.push(`| ${t.id} | ${t.status} | ${t.spec ? `\`${t.spec}\`` : "—"} | ${t.status === "GENERATED" ? "" : t.markers.length ? t.markers.map((m) => m.replace(/\|/g, "\\|")).join("<br>") : t.status === "BLOCKED" ? `no script emitted${notes ? " — see notes" : ""}` : claims.get(t.id) && claims.get(t.id) !== "GENERATED" ? "see notes" : ""} |`);
if (markers.length) { body.push("", "### Markers in the emitted files", ""); for (const m of markers) body.push(`- \`${m.file}:${m.line}\` ${m.text}`); }
if (drift.length) { body.push("", "### DRIFT notes", ""); for (const d of drift) body.push(`- \`${d.file}:${d.line}\` ${d.text}`); }
if (notes) body.push("", "### Writer notes", "", notes);
body.push("", "### Checks", "", `- typecheck: ${stat.typecheck}`, `- playwright test --list: ${stat.list}`, `- commits: ${commits.length}; files: ${files.length}`);
if (pf.repo.behind) body.push(`- branch was ${pf.repo.behind} commit(s) behind ${base} at generation time`);
const bodyFile = join(outDir, "pr-body.md");
writeFileSync(bodyFile, body.join("\n") + "\n");

// ── 5. secret scan — names only come back ───────────────────────────────────
const cs = pf.credential_source ?? {};
const scanArgs: string[] = [];
if (cs.sheet) scanArgs.push("--sheet", cs.sheet, ...(cs.tab ? ["--tab", cs.tab] : []), ...(cs.map ? ["--map", JSON.stringify(cs.map)] : []));
if (cs.env_file && existsSync(cs.env_file)) scanArgs.push("--env", cs.env_file);
let scan = "skipped (no credential source)";
if (scanArgs.length) {
  const targets = ["--files", bodyFile, "--dir", outDir];
  if (commits.length) targets.push("--git", repo, range);
  const s = runTool("secret-scan", [...scanArgs, ...targets]);
  scan = s.status === 0 ? "clean" : s.status === 1 ? `LEAK: ${s.stdout.trim().split("\n").filter((x) => /^LEAK/.test(x)).join(" | ")}` : `could not run: ${s.stderr.trim().split("\n")[0]}`;
  if (s.status === 1) FAIL(`secret scan: ${scan} — scrub and rewrite the commit before pushing`);
}

// ── 6. KB ───────────────────────────────────────────────────────────────────
let kbOut: Record<string, unknown> = { path: null };
if (pf.kb?.path) {
  const kb: string = pf.kb.path;
  const kbBase: string = pf.kb.head;
  const kdirty = gitDirty(kb);
  if (kdirty.length) FAIL(`KB clone has uncommitted changes (${kdirty.slice(0, 5).join(", ")}) — the writer commits its KB delta before finishing`);
  const head = gitHead(kb)!;
  const kfiles = head === kbBase ? [] : git(kb, ["diff", "--name-only", `${kbBase}..${head}`]).stdout.trim().split("\n").filter(Boolean);
  let lint = "skipped (no KB change)";
  if (kfiles.length) {
    const l = runTool("kb-lint", [kb, "--since", kbBase]);
    lint = l.status === 0 ? l.stdout.trim().split("\n").slice(-1)[0] ?? "ok" : l.status === 1 ? `FAIL: ${l.stdout.trim().split("\n").filter((x) => /^FAIL/.test(x)).join(" | ")}` : `could not run: ${l.stderr.trim().split("\n")[0]}`;
    if (l.status === 1) FAIL(`kb-lint ${lint}`);
    if (scanArgs.length) {
      const s = runTool("secret-scan", [...scanArgs, "--git", kb, `${kbBase}..${head}`]);
      if (s.status === 1) FAIL(`secret scan (KB): ${s.stdout.trim().split("\n").filter((x) => /^LEAK/.test(x)).join(" | ")}`);
    }
  }
  let pushed: string | null = null;
  const fails = findings.filter((f) => f.level === "FAIL").length;
  if (opts["push-kb"] && kfiles.length && !fails) {
    const pull = git(kb, ["pull", "--rebase", "--autostash"], 90_000);
    const push = pull.status === 0 ? gitPushUpstream(kb) : pull;
    if (push.status === 0) pushed = gitHead(kb);
    else WARN(`KB push failed: ${push.stderr.trim().split("\n")[0]} — commit left in place; the run's outstanding item`);
  }
  kbOut = { path: kb, base: kbBase, head, files: kfiles, lint, pushed };
}

const fails = findings.filter((f) => f.level === "FAIL").length;
console.log(JSON.stringify({ branch, base, commits, files, static: stat, tcs, outcome, counts: { generated: gen, partial: par, blocked: blk, total: n }, pr: { title, body_file: bodyFile, host: pf.repo.host, remote: !!pf.repo.remote, auto_create: pf.settings?.pr_auto_create ?? true }, noise, grouping, scan, kb: kbOut, findings, exit: fails ? 1 : 0 }));
process.exit(fails ? 1 : 0);
