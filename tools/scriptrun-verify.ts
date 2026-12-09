#!/usr/bin/env node
/**
 * scriptrun-verify.ts — verify a `/script-run` and deliver it, in ONE process.
 *
 * WHY THIS EXISTS
 * ---------------
 * After the runner returns, /script-run checks a closed contract: both run
 * reports exist and the execution report agrees with them, exactly one fix
 * pass, fix commits only on the branch, and no fix that changed test data,
 * a verification name or expected value, the step order, or that added a
 * sleep, a skip or a weaker check. Then a secret scan, the KB gate, the
 * pushes and the PR comment. The orchestrator used to do this by reading
 * diffs and files at the session's full context; it is mechanical, so this
 * does it once and prints one JSON.
 *
 * The KB is pushed to the branch its clone TRACKS (`gitPushUpstream`), not
 * with `git push origin HEAD`, which targets a remote branch named like the
 * local one and silently misses `main` on a clone whose branch is named
 * differently.
 *
 * USAGE
 *   node scriptrun-verify.ts --out <preflight out dir> [--no-static] [--push] [--comment]
 *     --push     push the fix commits to the branch (never force) and the KB
 *                delta, only when nothing FAILed
 *     --comment  post the execution report on the open PR/MR, after a push
 *
 * OUTPUT (stdout, JSON): branch, runs {run1, run2} totals, tcs[] {id, first,
 * final, fixed, report}, totals_line, commits, files, rules[], static, scan,
 * kb, push, comment, findings[] ({level, what}), exit.
 * Exit 0 green (warnings allowed), 1 a FAIL finding, 2 usage.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { firstLine, git, gitDirty, gitHead, gitPushUpstream, parseArgv, parseCsv, runTool, sh, staticChecks, vpNames } from "./support.ts";
import type { ResultSummary } from "./types.ts";

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), ["--out"]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const outDir = typeof opts.out === "string" ? resolve(opts.out) : null;
if (!outDir || !existsSync(join(outDir, "preflight.json"))) {
  console.error("usage: node scriptrun-verify.ts --out <dir written by scriptrun-preflight.ts> [--no-static] [--push] [--comment]");
  process.exit(2);
}
const pf = JSON.parse(readFileSync(join(outDir, "preflight.json"), "utf8"));
const repo: string = pf.repo.path;
const branch: string = pf.repo.branch;
const startHead: string = pf.repo.head;
const ids: string[] = pf.scope.tcs;
const fix: boolean = pf.settings.fix;
const files = pf.files as Record<string, string>;
const findings: { level: "FAIL" | "WARN"; what: string }[] = [];
const FAIL = (what: string) => findings.push({ level: "FAIL", what });
const WARN = (what: string) => findings.push({ level: "WARN", what });
const lc = (s: string) => s.toLowerCase();

// ── 1. the runs happened, once each ────────────────────────────────────────
const summarize = (file: string): ResultSummary | null => {
  if (!existsSync(file)) return null;
  const r = runTool("summarize-results", ["--playwright", file, "--tc", ids.join(",")]);
  if (r.status !== 0) { FAIL(`${file}: ${firstLine(r.stderr)} — not a Playwright JSON report`); return null; }
  return JSON.parse(r.stdout) as ResultSummary;
};
const s1 = summarize(files.run1!);
if (!existsSync(files.run1!)) FAIL("run1 report missing — the run did not happen; never relay a summary in its place");
const s2 = summarize(files.run2!);
const failed = (s: ResultSummary | null, id: string): boolean | null => {
  const ts = (s?.tests ?? []).filter((t) => t.tcid && lc(t.tcid) === lc(id));
  return ts.length ? ts.some((t) => t.status === "failed") : null;
};
const run1Failures = ids.filter((id) => failed(s1, id) === true).length;
if (fix && !existsSync(files.run2!)) {
  if (s1 && run1Failures === 0) WARN("no run2 — run1 had no failures, so there was nothing to re-run");
  else FAIL("run2 report missing — after the fix pass the runner re-runs once");
}
if (!fix && existsSync(files.run2!)) WARN("a run2 report exists on a --no-fix run");
if (existsSync(join(outDir, "run3"))) FAIL("a run3 exists — exactly one fix pass and one re-run");

// ── 2. the execution report agrees with the runs ───────────────────────────
const HEADER = ["Test Case Id", "First Run", "Cause", "Fix", "Final Run", "Notes"];
const rowsById = new Map<string, string[]>();
if (!existsSync(files.report_csv!)) FAIL("execution-report.csv missing");
else {
  const rows = parseCsv(readFileSync(files.report_csv!, "utf8"));
  if ((rows[0] ?? []).join(",") !== HEADER.join(",")) FAIL(`execution-report.csv header is "${(rows[0] ?? []).join(",")}", expected "${HEADER.join(",")}"`);
  for (const r of rows.slice(1)) {
    const id = (r[0] ?? "").trim();
    const canon = ids.find((i) => lc(i) === lc(id));
    if (!canon) { FAIL(`execution-report.csv has a row for ${id || "(blank)"}, which is not in scope`); continue; }
    if (rowsById.has(canon)) FAIL(`execution-report.csv has two rows for ${canon}`);
    rowsById.set(canon, r);
  }
  for (const id of ids) if (!rowsById.has(id)) FAIL(`execution-report.csv has no row for ${id}`);
}
if (!existsSync(files.report_md!)) FAIL("execution-report.md missing");
const said = (v: string | undefined): "passed" | "failed" | null => (/^\s*(passed|pass|fixed)\b/i.test(v ?? "") ? "passed" : /^\s*(failed|fail|regressed)\b/i.test(v ?? "") ? "failed" : null);
const tcs = ids.map((id) => {
  const f1 = failed(s1, id);
  const f2 = s2 ? failed(s2, id) : f1;
  const first = f1 === null ? null : f1 ? "failed" : "passed";
  const final = f2 === null ? null : f2 ? "failed" : "passed";
  if (s1 && f1 === null) WARN(`${id}: no result in run1 — the test did not run under its id`);
  const row = rowsById.get(id);
  let report: "agrees" | "disagrees" | "no row" = row ? "agrees" : "no row";
  if (row) {
    const r1 = said(row[1]);
    const r2 = said(row[4]);
    if (first && r1 && r1 !== first) { FAIL(`${id}: the report says First Run "${row[1]}", run1 says ${first}`); report = "disagrees"; }
    // a fix reverted after an earlier verify (a rule it broke) is reported `failed — unfixed` though run2 ran with it
    const reverted = /\brevert/i.test(`${row[3] ?? ""} ${row[4] ?? ""} ${row[5] ?? ""}`);
    if (reverted) WARN(`${id}: its fix was reverted after the run — the final state was not re-run`);
    else if (final && r2 && r2 !== final) { FAIL(`${id}: the report says Final Run "${row[4]}", ${s2 ? "run2" : "run1"} says ${final}`); report = "disagrees"; }
  }
  return { id, first, final, fixed: first === "failed" && final === "passed", regressed: first === "passed" && final === "failed", report };
});
const n1 = { passed: tcs.filter((t) => t.first === "passed").length, failed: tcs.filter((t) => t.first === "failed").length };
const n2 = { passed: tcs.filter((t) => t.final === "passed").length, failed: tcs.filter((t) => t.final === "failed").length };
const nFixed = tcs.filter((t) => t.fixed).length;
const totalsLine = `run1 ${n1.passed} passed / ${n1.failed} failed → fixed ${nFixed} → ${s2 ? "run2" : "final"} ${n2.passed} passed / ${n2.failed} failed${pf.repo.behind ? ` · branch ${pf.repo.behind} commit(s) behind ${pf.repo.base_ref}` : ""}`;

// ── 3. the branch: one fix pass, committed, nothing stray ──────────────────
const current = git(repo, ["branch", "--show-current"]).stdout.trim();
if (current !== branch) FAIL(`the repo is on "${current}", expected ${branch}`);
const dirty = gitDirty(repo).filter((l) => !/\s\.index\//.test(l));
if (dirty.length) FAIL(`uncommitted changes (${dirty.slice(0, 5).join(", ")}) — the runner commits each fix by explicit path`);
const range = `${startHead}..HEAD`;
const commits = git(repo, ["log", "--format=%h %s", range]).stdout.trim().split("\n").filter(Boolean);
const changed = git(repo, ["diff", "--name-only", range]).stdout.trim().split("\n").filter(Boolean);
if (!fix && commits.length) FAIL(`a --no-fix run left ${commits.length} commit(s) on ${branch}`);
for (const c of commits) {
  const m = /^\S+ fix\(([^)]+)\):/.exec(c);
  if (!m) WARN(`commit "${c}" is not \`fix(<TC id>): …\``);
  else if (!m[1]!.split(/[,\s]+/).some((x) => ids.some((i) => lc(i) === lc(x)))) WARN(`commit "${c}" names no in-scope TC`);
}
for (const f of changed) if (/^(\.index\/|node_modules\/|test-results\/|playwright-report\/|reports?\/)/.test(f)) FAIL(`forbidden path committed: ${f}`);

// ── 4. the fix rules, applied to the diff ──────────────────────────────────
const rules: { rule: string; level: "FAIL" | "WARN"; where: string; note: string }[] = [];
const rule = (r: string, level: "FAIL" | "WARN", where: string, note: string) => { rules.push({ rule: r, level, where, note }); (level === "FAIL" ? FAIL : WARN)(`${r} at ${where}: ${note}`); };
const SLEEP = /\bwaitForTimeout\s*\(|\bsetTimeout\s*\(|\bsleep\s*\(/;
const SKIP = /\btest\.(skip|fixme|only|fail)\s*\(|\b(describe|it)\.(skip|only)\s*\(/;
const VERIF = /\bexpect(?:\.soft|\.poll)?\s*\(|\b\w*(?:VP|Vp|vp|Verif|verif)\w*\s*\(/;
const STRICT = /\.(toHaveText|toEqual|toStrictEqual|toBe|toHaveValue|toHaveCount)\s*\(/;
const LOOSE = /\.(toContainText|toMatch|toBeTruthy|toBeDefined|toBeGreaterThan(?:OrEqual)?|toBeLessThan(?:OrEqual)?)\s*\(/;
const LOCATOR = /getBy\w+\s*\(|\blocator\s*\(|\$\$?\s*\(|\.(click|fill|check|uncheck|selectOption|press|hover|waitFor|waitForSelector|setInputFiles|type)\s*\(|\bstate\s*:/;
const LITERAL = /(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const VP_LITERAL = /\b\w*(?:VP|Vp|vp)\w*\s*\(.*,\s*(['"`])[^'"`]*\1\s*\)\s*;?\s*$/;
const literals = (line: string): string[] => [...line.matchAll(LITERAL)].map((m) => m[2]!);
const vpSheetNames = new Set(pf.sheet?.vp_tab && pf.sheet?.path ? vpNames(pf.sheet.path, pf.sheet.vp_tab) : []);
if (commits.length) {
  const diff = git(repo, ["diff", "-U0", range, "--", "*.ts", "*.js"]).stdout.split("\n");
  interface Hunk { file: string; at: number; minus: string[]; plus: string[] }
  const hunks: Hunk[] = [];
  let file = "";
  for (const l of diff) {
    if (l.startsWith("+++ ")) { file = l.slice(6); continue; }
    if (l.startsWith("--- ")) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { hunks.push({ file, at: Number(h[1]), minus: [], plus: [] }); continue; }
    const cur = hunks.at(-1);
    if (!cur) continue;
    if (l.startsWith("-")) cur.minus.push(l.slice(1));
    else if (l.startsWith("+")) cur.plus.push(l.slice(1));
  }
  const verifDelta = new Map<string, number>();
  for (const h of hunks) {
    const where = `${h.file}:${h.at}`;
    const isSpec = /\.(spec|test)\.[cm]?[jt]s$/.test(h.file);
    for (const p of h.plus) {
      if (SLEEP.test(p)) rule("sleep-added", "FAIL", where, "a fixed wait was added — wait on a condition instead");
      if (SKIP.test(p)) rule("skip-added", "FAIL", where, "a test was skipped, focused or marked failing");
      if (/force\s*:\s*true/.test(p)) rule("force-click", "WARN", where, "`force: true` added — a review flag in the conventions");
      if (VP_LITERAL.test(p)) rule("vp-records-literal", "WARN", where, "a verification records a literal — never the expected value or a constant as the actual");
    }
    verifDelta.set(h.file, (verifDelta.get(h.file) ?? 0) + h.plus.filter((l) => VERIF.test(l)).length - h.minus.filter((l) => VERIF.test(l)).length);
    if (h.minus.some((l) => STRICT.test(l)) && h.plus.some((l) => LOOSE.test(l)) && h.plus.filter((l) => STRICT.test(l)).length < h.minus.filter((l) => STRICT.test(l)).length) rule("comparison-loosened", "WARN", where, "a strict matcher became a looser one");
    if (!isSpec) continue;
    // a spec carries test data, verification names, expected values and titles — none is a fix's to change
    const code = (ls: string[]) => ls.filter((l) => !/^\s*(import\b|\}\s*from\b|\/\/)/.test(l));
    const minus = code(h.minus);
    const plus = code(h.plus);
    const added = plus.flatMap(literals);
    const removed = minus.flatMap(literals);
    const left = [...added];
    const gone: string[] = [];
    for (const r of removed) { const i = left.indexOf(r); if (i >= 0) left.splice(i, 1); else gone.push(r); }
    const renamedToVp = left.filter((a) => vpSheetNames.has(a));
    if (gone.length) {
      if (renamedToVp.length && gone.length <= renamedToVp.length) rules.push({ rule: "vp-renamed-to-sheet", level: "WARN", where, note: "a verification name was corrected to its exact VP-sheet name" });
      else if (minus.some((l) => LOCATOR.test(l) && literals(l).some((x) => gone.includes(x)))) rule("spec-locator-changed", "WARN", where, "a locator in a spec changed — allowed as a fix, but locators belong in page objects");
      else rule("spec-literal-changed", "FAIL", where, `${gone.length} string literal(s) in the spec changed or went — test data, a verification name, an expected value or a title; a fix never changes those`);
    }
    if (!gone.length && left.length && !plus.every((l) => LOCATOR.test(l) || !literals(l).length) && !renamedToVp.length) rule("spec-literal-added", "WARN", where, "a string literal was added to a spec — confirm it is not new test data or a new expected value");
  }
  for (const [f, d] of verifDelta) if (d < 0) rule("verification-removed", "FAIL", f, `${-d} verification line(s) removed — a fix never drops a verification`);
  // step order: the step markers of each changed spec, before and after
  for (const f of changed.filter((x) => /\.(spec|test)\.[cm]?[jt]s$/.test(x))) {
    const before = git(repo, ["show", `${startHead}:${f}`]);
    if (before.status !== 0 || !existsSync(join(repo, f))) continue;
    const steps = (t: string) => t.split("\n").map((l) => /test\.step\(\s*(['"`])(.*?)\1/.exec(l)?.[2] ?? /^\s*\/\/\s*(?:step\s*)?(\d+[.)].*)$/i.exec(l)?.[1]?.trim() ?? null).filter((x): x is string => !!x);
    const a = steps(before.stdout);
    const b = steps(readFileSync(join(repo, f), "utf8"));
    if (a.join("\n") !== b.join("\n")) rule("steps-changed", "FAIL", f, [...a].sort().join("\n") === [...b].sort().join("\n") ? "the step order changed" : "steps were added, removed or renamed");
  }
}

// ── 5. static checks on the final state ────────────────────────────────────
let stat: Record<string, unknown> = { typecheck: "skipped", list: "skipped" };
if (!opts["no-static"] && commits.length) {
  const sc = staticChecks(repo, pf.scope.specs as string[]);
  if (sc.skipped) WARN(sc.skipped);
  else { stat = { typecheck: sc.typecheck, list: sc.list }; for (const f of sc.failures) FAIL(f); }
}

// ── 6. the comment body, then the secret scan over everything that leaves ──
const commentFile = join(outDir, "pr-comment.md");
if (existsSync(files.report_md!)) {
  const md = readFileSync(files.report_md!, "utf8");
  const head = md.split("\n").filter((l) => l.trim()).slice(0, 4).join("\n");
  writeFileSync(commentFile, /run1/i.test(head) ? md : `**AI Lens script-run** — ${totalsLine}\n\n${md}`);
}
const cs = pf.credential_source ?? {};
const scanArgs: string[] = [];
if (cs.sheet) scanArgs.push("--sheet", cs.sheet, ...(cs.tab ? ["--tab", cs.tab] : []), ...(cs.map ? ["--map", JSON.stringify(cs.map)] : []));
if (cs.env_file && existsSync(cs.env_file)) scanArgs.push("--env", cs.env_file);
let scan = "skipped (no credential source)";
if (scanArgs.length) {
  const leaving = [files.report_csv!, files.report_md!, commentFile].filter((f) => existsSync(f));
  const s = runTool("secret-scan", [...scanArgs, ...(leaving.length ? ["--files", ...leaving] : []), ...(commits.length ? ["--git", repo, range] : [])]);
  scan = s.status === 0 ? "clean" : s.status === 1 ? `LEAK: ${s.stdout.trim().split("\n").filter((x) => /^LEAK/.test(x)).join(" | ")}` : `could not run: ${firstLine(s.stderr)}`;
  if (s.status === 1) FAIL(`secret scan: ${scan} — scrub it (rewrite an unpushed commit) before anything is pushed or posted`);
  else if (s.status !== 0) WARN(`secret scan ${scan}`);
}

// ── 7. KB ──────────────────────────────────────────────────────────────────
let kbOut: Record<string, unknown> = { path: null };
let kbFiles: string[] = [];
if (pf.kb?.path) {
  const kb: string = pf.kb.path;
  const kbBase: string = pf.kb.head;
  const kdirty = gitDirty(kb);
  if (kdirty.length) FAIL(`KB clone has uncommitted changes (${kdirty.slice(0, 5).join(", ")}) — the runner commits what it appends`);
  const head = gitHead(kb)!;
  kbFiles = head === kbBase ? [] : git(kb, ["diff", "--name-only", `${kbBase}..${head}`]).stdout.trim().split("\n").filter(Boolean);
  let lint = "skipped (no KB change)";
  if (kbFiles.length) {
    const l = runTool("kb-lint", [kb, "--since", kbBase]);
    lint = l.status === 0 ? l.stdout.trim().split("\n").slice(-1)[0] ?? "ok" : l.status === 1 ? `FAIL: ${l.stdout.trim().split("\n").filter((x) => /^FAIL/.test(x)).join(" | ")}` : `could not run: ${firstLine(l.stderr)}`;
    if (l.status === 1) FAIL(`kb-lint ${lint}`);
    if (scanArgs.length) {
      const s = runTool("secret-scan", [...scanArgs, "--git", kb, `${kbBase}..${head}`]);
      if (s.status === 1) FAIL(`secret scan (KB): ${s.stdout.trim().split("\n").filter((x) => /^LEAK/.test(x)).join(" | ")}`);
    }
  }
  kbOut = { path: kb, base: kbBase, head, files: kbFiles, lint, pushed: null };
}

// ── 8. push — only when green ──────────────────────────────────────────────
const fails = () => findings.filter((f) => f.level === "FAIL").length;
const push: Record<string, unknown> = { repo: null, kb: null };
if (opts.push && !fails()) {
  if (commits.length) {
    git(repo, ["fetch", "origin", branch], 90_000);
    if (git(repo, ["merge-base", "--is-ancestor", `origin/${branch}`, "HEAD"]).status !== 0) FAIL(`origin/${branch} moved during the run (someone else pushed) — not pushed; reconciling the two is a person's decision`);
    else {
      const p = git(repo, ["push", "origin", `HEAD:refs/heads/${branch}`], 90_000);
      if (p.status === 0) push.repo = gitHead(repo);
      else FAIL(`push to origin/${branch} failed: ${firstLine(p.stderr)} — the fixes are committed locally, not delivered`);
    }
  } else push.repo = "nothing to push";
  if (pf.kb?.path && kbFiles.length && !fails()) {
    const kb: string = pf.kb.path;
    const pull = git(kb, ["pull", "--rebase", "--autostash"], 90_000);
    const p = pull.status === 0 ? gitPushUpstream(kb) : { ...pull, target: "(pull failed)" };
    if (p.status === 0) { push.kb = gitHead(kb); kbOut.pushed = push.kb; }
    else WARN(`KB push to ${p.target} failed: ${firstLine(p.stderr)} — the commit stays local; the run's outstanding item, not a run failure`);
  } else if (pf.kb?.path) push.kb = "nothing to push";
}

// ── 9. comment — after a successful push, on the open PR/MR ────────────────
const comment: Record<string, unknown> = { posted: false, detail: "not asked (--comment)" };
if (opts.comment) {
  const pr = pf.repo.pr as { number: number; url: string } | null;
  if (fails()) comment.detail = "not posted: the verify has FAIL findings";
  else if (opts.push && !push.repo) comment.detail = "not posted: nothing was pushed";
  else if (!pr) comment.detail = "no open PR/MR for the branch";
  else if (!existsSync(commentFile)) comment.detail = "no execution-report.md to post";
  else {
    const r = pf.repo.host === "gitlab"
      ? sh("glab", ["mr", "note", String(pr.number), "--message", readFileSync(commentFile, "utf8")], { cwd: repo, timeoutMs: 60_000 })
      : sh("gh", ["pr", "comment", pr.url, "--body-file", commentFile], { cwd: repo, timeoutMs: 60_000 });
    if (r.status === 0) { comment.posted = true; comment.detail = firstLine(r.stdout) || pr.url; }
    else { comment.detail = `failed: ${firstLine(r.stderr) || `exit ${r.status}`}`; WARN(`PR/MR comment ${comment.detail}`); }
  }
}

console.log(JSON.stringify({ branch, base: pf.repo.base_ref, behind: pf.repo.behind, runs: { run1: s1?.totals ?? null, run2: s2?.totals ?? null }, tcs, totals_line: totalsLine, commits, files: changed, rules, static: stat, scan, kb: kbOut, push, comment, comment_file: existsSync(commentFile) ? commentFile : null, findings, exit: fails() ? 1 : 0 }));
process.exit(fails() ? 1 : 0);
