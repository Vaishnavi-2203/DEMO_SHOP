#!/usr/bin/env node
/**
 * explore-verify.ts — verify a chunk's result and render the reports, in ONE
 * process.
 *
 * WHY THIS EXISTS
 * ---------------
 * The /explore verify step is a closed contract — verdict set, cause rules,
 * the test-data stop rule, one row per TC, secret scan, kb-lint, KB commit
 * shape, push. Measured on a real Kiro run (2026-11-13): the orchestrator
 * checked it by reading the report and KB files 64 times across the chunks,
 * then rewrote the markdown tally by hand — all at the main session's full
 * context, and the walker meanwhile re-read the growing report files to
 * append to them. None of it needs judgment, so none of it should cost a
 * model request. The walker now appends one JSON line per TC; this tool
 * validates the lines, renders the DevRev CSV and the markdown from them
 * (the CSV is the intake contract; the markdown is derived), runs the two
 * deterministic gates, and pushes the KB when everything is green.
 *
 * USAGE
 *   node explore-verify.ts --out <preflight out dir> [--chunk N] [--push]
 *        [--render-only] [--kb-only]
 *   node explore-verify.ts --out <dir> --stop blocked:environment|not-run:<cause>
 *        --reason "<one line>"
 *
 * --stop is the early-exit path: the run stopped before (or between) walks —
 * the app is unreachable, the browser tool cannot be loaded, the sign-in never
 * fired. It writes one line for every in-scope TC that has none yet, with the
 * given verdict, cause and reason, and renders the reports. Measured on a Kiro
 * eval (2026-11-19): an orchestrator that stopped early told the user why in
 * chat and wrote NO report, so the TC owners got nothing to act on. A stopped
 * run still hands over one row per TC. The line checks are skipped (the lines
 * are this call's own); the KB-state and secret-scan gates still run.
 *
 * OUTPUT (stdout, JSON): rows, counts, findings[] ({level: FAIL|WARN, what}),
 * reports {csv, md}, kb {head, commits, files, lint, pushed}, exit. Exit 0
 * green (warnings allowed), 1 a FAIL finding, 2 usage.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { csvLine, git, gitDirty, gitHead, gitPushUpstream, parseArgv, runTool, today } from "./support.ts";
import type { Cause, Verdict } from "./types.ts";

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), ["--out", "--chunk", "--stop", "--reason"]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const outDir = typeof opts.out === "string" ? resolve(opts.out) : null;
if (!outDir || !existsSync(join(outDir, "preflight.json"))) {
  console.error("usage: node explore-verify.ts --out <dir written by explore-preflight.ts> [--chunk N] [--push] [--render-only]");
  process.exit(2);
}
const pf = JSON.parse(readFileSync(join(outDir, "preflight.json"), "utf8"));
const chunkN = typeof opts.chunk === "string" ? Number(opts.chunk) : null;
const chunkIds: string[] = chunkN ? (pf.sheet.chunks.find((c: any) => c.n === chunkN)?.ids ?? []) : pf.sheet.tcs;
const allIds: string[] = pf.sheet.tcs;

const VERDICTS = new Set<Verdict>(["correct", "incorrect", "blocked", "not-run"]);
const BLOCKED = new Set<Cause>(["entitlement", "test-data", "environment", "session", "timebox"]);
const NOTRUN = new Set<Cause>(["permission", "credentials", "config", "agent-error"]);

interface Line { id: string; verdict: Verdict; cause?: string; reason: string; remarks?: string; ai_lens_data?: string; steps?: number; looks?: number }
const findings: { level: "FAIL" | "WARN"; what: string }[] = [];
const FAIL = (what: string) => findings.push({ level: "FAIL", what });
const WARN = (what: string) => findings.push({ level: "WARN", what });

// ── 1. the verdict lines ───────────────────────────────────────────────────
const vfile: string = pf.files.verdicts;
let stopped: string[] = [];
if (opts.stop !== undefined) {
  const [v, c] = String(opts.stop).split(":") as [Verdict, Cause];
  const reason = typeof opts.reason === "string" ? opts.reason.trim() : "";
  const ok = (v === "blocked" && BLOCKED.has(c)) || (v === "not-run" && NOTRUN.has(c));
  if (!ok || !reason) {
    console.error("usage: --stop blocked:<entitlement|test-data|environment|session|timebox> | not-run:<permission|credentials|config|agent-error>, with a non-empty --reason");
    process.exit(2);
  }
  const have = new Set<string>();
  if (existsSync(vfile))
    for (const raw of readFileSync(vfile, "utf8").split("\n")) {
      try { const id = JSON.parse(raw)?.id; if (id) have.add(String(id).toLowerCase()); } catch {}
    }
  stopped = chunkIds.filter((id) => !have.has(id.toLowerCase()));
  for (const id of stopped) appendFileSync(vfile, JSON.stringify({ id, verdict: v, cause: c, reason, remarks: "", ai_lens_data: "", steps: 0, looks: 0 }) + "\n");
}
const latest = new Map<string, Line>();
let parsed = 0;
if (existsSync(vfile)) {
  for (const [i, raw] of readFileSync(vfile, "utf8").split("\n").entries()) {
    if (!raw.trim()) continue;
    try {
      const l = JSON.parse(raw) as Line;
      if (!l.id) { FAIL(`verdicts.jsonl line ${i + 1}: no id`); continue; }
      latest.set(String(l.id), l); // a later line for the same id supersedes (re-walk)
      parsed++;
    } catch {
      FAIL(`verdicts.jsonl line ${i + 1}: not JSON`);
    }
  }
}
const lower = new Map(allIds.map((id) => [id.toLowerCase(), id]));
for (const [id, l] of latest) {
  const canon = lower.get(id.toLowerCase());
  if (!canon) { WARN(`${id}: not an in-scope TC id — ignored in the reports`); latest.delete(id); continue; }
  if (canon !== id) { latest.delete(id); latest.set(canon, { ...l, id: canon }); }
}
if (!opts["render-only"] && opts.stop === undefined) {
  for (const id of chunkIds) {
    const l = latest.get(id);
    if (!l) { FAIL(`${id}: no verdict line — the walk did not finish this TC (not-run / agent-error if nothing can be recovered)`); continue; }
    if (!VERDICTS.has(l.verdict)) { FAIL(`${id}: verdict "${l.verdict}" is not one of correct/incorrect/blocked/not-run`); continue; }
    const cause = (l.cause ?? "").trim();
    if (l.verdict === "blocked" && !BLOCKED.has(cause as Cause)) FAIL(`${id}: blocked needs a Cause from entitlement/test-data/environment/session/timebox (got "${cause}")`);
    if (l.verdict === "not-run" && !NOTRUN.has(cause as Cause)) FAIL(`${id}: not-run needs a Cause from permission/credentials/config/agent-error (got "${cause}")`);
    if ((l.verdict === "correct" || l.verdict === "incorrect") && cause) FAIL(`${id}: ${l.verdict} must carry no Cause (got "${cause}")`);
    if (!String(l.reason ?? "").trim()) FAIL(`${id}: empty reason`);
    const data = String(l.ai_lens_data ?? "");
    if (/\b(created|substituted):/i.test(data)) FAIL(`${id}: AI Lens Data has a created:/substituted: line — a TC that needed either must be blocked (test-data), never completed with AI Lens's own data`);
    if (data.trim() && !/^\s*filled:/im.test(data)) WARN(`${id}: AI Lens Data is not in 'filled: …' form`);
    if (l.verdict === "blocked" && /\b(permission|denied|classifier|credential|config|not registered|__aiLens|login-fill|mechanism)\b/i.test(`${l.reason} ${l.remarks ?? ""}`))
      WARN(`${id}: blocked, but the reason reads like an AI Lens failure — if the product was never observed for this TC it is not-run`);
    if (l.verdict === "not-run" && /\bstep \d+|screen|field|button|option\b/i.test(l.reason)) WARN(`${id}: not-run reason names product detail — a not-run carries no product statement`);
    if (typeof l.looks === "number" && typeof l.steps === "number" && l.steps > 0 && l.looks > l.steps) WARN(`${id}: ${l.looks} observations for ${l.steps} steps — more looks than steps; batch runs of read-only steps`);
  }
  const chunkLines = chunkIds.map((id) => latest.get(id)).filter(Boolean) as Line[];
  if (chunkLines.length && chunkLines.every((l) => l.verdict === "not-run")) FAIL(`every TC in scope is not-run (${[...new Set(chunkLines.map((l) => l.cause))].join(", ")}) — the run did not happen; fix the blocker and re-run, do not hand these rows on`);
}

// ── 2. render the reports from the lines (CSV = the DevRev intake contract) ─
const rows = allIds.map((id) => latest.get(id)).filter(Boolean) as Line[];
const counts = { correct: 0, incorrect: 0, blocked: 0, "not-run": 0 } as Record<string, number>;
for (const r of rows) if (r.verdict in counts) counts[r.verdict]!++;
const withData = (r: Line) => /^\s*filled:/im.test(String(r.ai_lens_data ?? ""));
const csv = ["Test Case Id,Verdict,Cause,Reason,Remarks,AI Lens Data", ...rows.map((r) => csvLine([r.id, r.verdict, r.cause ?? "", r.reason, r.remarks ?? "", r.ai_lens_data ?? ""]))].join("\n") + "\n";
const sheetName = basename(pf.sheet.path);
const md: string[] = [];
md.push(`# Exploration report — ${sheetName}`, "");
md.push(`Product: ${pf.product} · Explored: ${today()} · TCs: ${rows.length} of ${allIds.length} in scope (correct ${counts.correct} · incorrect ${counts.incorrect} · blocked ${counts.blocked} · not-run ${counts["not-run"]})`);
const created = rows.filter(withData);
md.push(`Mutation: ${pf.settings?.mutation ? (created.length ? "permitted — AI Lens test data listed below" : "permitted — no AI Lens test data needed") : "not permitted — no records created"}`);
if (rows.length && rows.every((r) => r.verdict === "not-run")) md.push("", "**The run did not happen: every test case is `not-run`.** Fix the named blocker and re-run.");
md.push("", "| Test Case Id | Verdict | Cause | Reason |", "| --- | --- | --- | --- |");
const cell = (s: unknown) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
for (const r of rows) md.push(`| ${r.id} | ${r.verdict}${withData(r) ? " — with AI Lens test data" : ""} | ${r.cause ?? ""} | ${cell(r.reason)} |`);
if (created.length) {
  md.push("", "## AI Lens test data and records created", "", "| Test Case Id | Type | What AI Lens did | Why |", "| --- | --- | --- | --- |");
  for (const r of created)
    for (const line of String(r.ai_lens_data).split("\n").map((s) => s.trim()).filter(Boolean)) {
      const m = /^(filled):\s*(.*?)(?:;\s*why:\s*(.*))?$/i.exec(line);
      md.push(`| ${r.id} | ${m ? m[1]!.toLowerCase() : "note"} | ${cell(m ? m[2] : line)} | ${cell(m?.[3] ?? "")} |`);
    }
}
const detailed = rows.filter((r) => String(r.remarks ?? "").trim());
if (detailed.length) {
  md.push("", "## Details", "");
  for (const r of detailed) md.push(`### ${r.id}`, "", ...String(r.remarks).split("\n").map((l) => (l.trim() ? (l.trim().startsWith("-") ? l.trim() : `- ${l.trim()}`) : "")), "");
}
writeFileSync(pf.files.reports.csv, csv);
writeFileSync(pf.files.reports.md, md.join("\n").replace(/\n{3,}/g, "\n\n") + "\n");

const result: Record<string, unknown> = { chunk: chunkN, rows: rows.length, parsed_lines: parsed, counts, reports: pf.files.reports, findings, ...(opts.stop !== undefined ? { stopped } : {}) };
if (opts["render-only"]) {
  console.log(JSON.stringify(result));
  process.exit(0);
}

// ── 3. KB: committed? lint? shape? ──────────────────────────────────────────
const kb: string = pf.kb.path;
const kbBase: string = pf.kb.head;
const head = gitHead(kb)!;
const dirty = gitDirty(kb);
if (dirty.length) FAIL(`KB clone has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}) — the walker must commit its delta before finishing; an uncommitted delta cannot be pushed`);
const range = `${kbBase}..${head}`;
const commits = head === kbBase ? [] : git(kb, ["log", "--format=%h %s", range]).stdout.trim().split("\n").filter(Boolean);
const files = head === kbBase ? [] : git(kb, ["diff", "--name-only", range]).stdout.trim().split("\n").filter(Boolean);
for (const f of files) if (!/\.md$/.test(f)) WARN(`KB commit touches a non-markdown file: ${f} — only entries and the index belong in the KB`);
for (const f of files) if (/report|verdict|walk-log|\.csv$|\.json$/i.test(f)) FAIL(`KB commit carries a run artifact: ${f}`);
let lint: { status: number | null; summary: string } = { status: 0, summary: "skipped (no KB change)" };
if (files.length) {
  const l = runTool("kb-lint", [kb, "--since", kbBase]);
  lint = { status: l.status, summary: l.stdout.trim().split("\n").slice(-1)[0] ?? "" };
  if (l.status === 1) FAIL(`kb-lint: ${l.stdout.trim().split("\n").filter((x) => /^FAIL/.test(x)).join(" | ") || lint.summary}`);
  else if (l.status === 2) WARN(`kb-lint could not run: ${l.stderr.trim().split("\n")[0]}`);
}

// ── 4. secret scan — names only ever come back ─────────────────────────────
const scanArgs: string[] = [];
const cs = pf.credential_source ?? { sheet: pf.credentials?.source === "sheet" ? pf.sheet.path : null, tab: pf.sheet.tab, map: null, env_file: pf.credentials?.env_file ?? null };
if (cs.sheet) scanArgs.push("--sheet", cs.sheet, ...(cs.tab ? ["--tab", cs.tab] : []), ...(cs.map ? ["--map", JSON.stringify(cs.map)] : []));
if (cs.env_file && existsSync(cs.env_file)) scanArgs.push("--env", cs.env_file);
let scan: { status: number | null; summary: string } = { status: 0, summary: "skipped (no credential source)" };
if (scanArgs.length) {
  const targets = ["--files", pf.files.reports.md, pf.files.reports.csv, ...(existsSync(vfile) ? [vfile] : []), "--dir", outDir];
  if (files.length) targets.push("--git", kb, range);
  const s = runTool("secret-scan", [...scanArgs, ...targets]);
  scan = { status: s.status, summary: s.stdout.trim().split("\n").filter((x) => /^LEAK/.test(x)).join(" | ") || s.stdout.trim().split("\n").slice(-1)[0] || "" };
  if (s.status === 1) FAIL(`secret scan: ${scan.summary} — scrub, and rewrite an unpushed KB commit if the value is in one`);
  else if (s.status === 2) WARN(`secret scan could not run: ${s.stderr.trim().split("\n")[0]}`);
}

// ── 5. residue for the next chunk ───────────────────────────────────────────
if (chunkN) {
  const lines = chunkIds.map((id) => latest.get(id)).filter(Boolean) as Line[];
  const rec = lines.filter(withData).map((l) => `- ${l.id}: ${String(l.ai_lens_data).replace(/\s*\n\s*/g, "; ")}`);
  appendFileSync(pf.files.residue, `\n## After chunk ${chunkN} (${today()})\n\nPrior verdicts — CLAIMS to re-test if you meet these TCs again, never evidence:\n${lines.map((l) => `- ${l.id}: ${l.verdict}${l.cause ? ` (${l.cause})` : ""}`).join("\n")}\n${rec.length ? `\nRecords / values AI Lens filled (do not consume or depend on them):\n${rec.join("\n")}\n` : ""}`);
}

// ── 6. push ────────────────────────────────────────────────────────────────
const fails = findings.filter((f) => f.level === "FAIL").length;
let pushed: string | null = null;
if (opts.push && !fails && files.length) {
  const pull = git(kb, ["pull", "--rebase", "--autostash"], 90_000);
  if (pull.status !== 0) WARN(`KB pull --rebase failed: ${pull.stderr.trim().split("\n")[0]} — commit left in place; push is the run's outstanding item`);
  else {
    const push = gitPushUpstream(kb);
    if (push.status === 0) pushed = gitHead(kb);
    else WARN(`KB push to ${push.target} failed: ${push.stderr.trim().split("\n")[0]} — commit left in place; push is the run's outstanding item`);
  }
} else if (opts.push && !files.length) pushed = "nothing to push";

result.kb = { head, base: kbBase, commits, files, lint, scan, pushed };
result.exit = fails ? 1 : 0;
console.log(JSON.stringify(result));
process.exit(fails ? 1 : 0);
