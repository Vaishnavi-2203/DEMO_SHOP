#!/usr/bin/env node
/**
 * kiro-usage.ts — where a Kiro session's credits went, from Kiro's own
 * transcripts. The Kiro twin of profile-run.ts.
 *
 * WHY THIS EXISTS
 * ---------------
 * Kiro meters credits by context size × model requests, and shows one number
 * per prompt. That is not enough to tune a run: the question is always which
 * subagent, which tool, which re-read. Kiro keeps everything needed under
 * ~/.kiro/sessions/<workspace-id>/<session>/ — a messages.jsonl with a
 * `usage_summary` per turn (credits + the model request ids) and one JSONL per
 * subagent execution. This tool reads them and prints, per turn: credits,
 * requests, the subagents it spawned, each one's request count, how large its
 * context grew, its MCP tool mix and its biggest file reads. Measured once by
 * hand on 2026-11-13 (a 20-TC exploration: 209 credits, 1,075 requests, one
 * subagent at 416 KB of context) — the numbers this tool exists to keep
 * visible.
 *
 * Read-only. Prints no transcript content: paths, tool names, counts and sizes.
 *
 * USAGE
 *   node kiro-usage.ts [--sessions <dir>] [--workspace <path>] [--last N] [--json]
 *     --sessions   default ~/.kiro/sessions
 *     --workspace  only sessions opened on this folder (matches session.json)
 *     --last N     the N most recently modified sessions (default 5)
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgv } from "./support.ts";

const { opts } = parseArgv(process.argv.slice(2), ["--sessions", "--workspace", "--last"]);
const ROOT = typeof opts.sessions === "string" ? resolve(opts.sessions) : join(homedir(), ".kiro", "sessions");
const WS = typeof opts.workspace === "string" ? resolve(opts.workspace) : null;
const LAST = Number(typeof opts.last === "string" ? opts.last : 5);
if (!existsSync(ROOT)) {
  console.error(`no Kiro sessions directory at ${ROOT}`);
  process.exit(2);
}

type Rec = Record<string, any>;
const rows = (f: string): Rec[] =>
  readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((x): x is Rec => !!x)
    .map((x) => x.payload ?? x);
const kb = (n: number): string => `${(n / 1024).toFixed(0)}K`;
const short = (p: string): string => p.replace(homedir(), "~").split("/").slice(-2).join("/");

export interface SubRun {
  id: string;
  agent: string;
  model: string;
  requests: number;
  final_ctx: number;
  results: number;
  reasoning_out: number;
  mcp: Record<string, { n: number; bytes: number }>;
  reads: [number, string][];
}

export function analyzeSub(file: string, agent: string): SubRun {
  const r = rows(file);
  const calls: Record<string, Rec> = {};
  let ctx = 0, requests = 0, results = 0, reasoning = 0, model = "";
  const mcp: SubRun["mcp"] = {};
  const reads: [number, string][] = [];
  for (const p of r) {
    if (p.reasoningModelId) model = String(p.reasoningModelId).replace(/^qdev::/, "");
    if (p.type === "tool_call") { calls[p.toolCallId] = p; ctx += JSON.stringify(p.args ?? {}).length; }
    if (p.type === "tool_result") {
      const call = calls[p.toolCallId] ?? {};
      const b = JSON.stringify(p.content ?? "").length;
      results += b; ctx += b; requests++;
      if (call.toolName === "tool_call") { const n = String(call.args?.tool_id ?? call.args?.toolName ?? "?").replace(/^playwright::/, ""); mcp[n] = mcp[n] ?? { n: 0, bytes: 0 }; mcp[n].n++; mcp[n].bytes += b; }
      if (call.toolName === "read_file" || call.toolName === "read_files") reads.push([b, String(call.args?.path ?? JSON.stringify(call.args?.paths ?? ""))]);
    }
    if (p.type === "assistant" && p.operationType === "Reasoning") reasoning += String(p.content ?? "").length;
    if (p.type === "assistant" && p.operationType === "Say") ctx += String(p.content ?? "").length;
  }
  return { id: file.split("/").pop()!.replace(/\.jsonl$/, ""), agent, model, requests: requests + 1, final_ctx: ctx, results, reasoning_out: reasoning, mcp, reads: reads.sort((a, b) => b[0] - a[0]).slice(0, 6) };
}

interface Turn { start: string; user: string; credits: number; requests: number; calls: number; ctx: number; tools: Record<string, number>; subs: SubRun[] }

function analyzeSession(dir: string): { title: string; workspace: string; model: string; turns: Turn[] } | null {
  const mf = join(dir, "messages.jsonl");
  if (!existsSync(mf)) return null;
  const meta = existsSync(join(dir, "session.json")) ? JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) : {};
  const msgs = rows(mf);
  const turns: Turn[] = [];
  let t: Turn | null = null;
  let lastUser = "";
  for (const p of msgs) {
    if (p.type === "user") lastUser = String(p.content ?? "").replace(/\s+/g, " ").slice(0, 100);
    if (p.type === "turn_start") { t = { start: "", user: lastUser, credits: 0, requests: 0, calls: 0, ctx: 0, tools: {}, subs: [] }; turns.push(t); continue; }
    if (!t) continue;
    if (p.type === "usage_summary") { t.credits += (p.promptTurnSummaries ?? []).reduce((a: number, x: Rec) => a + (x.usage ?? 0), 0); t.requests += (p.requestIds ?? []).length; }
    if (p.type === "tool_call") { t.calls++; t.ctx += JSON.stringify(p.args ?? {}).length; t.tools[p.toolName] = (t.tools[p.toolName] ?? 0) + 1; }
    if (p.type === "tool_result") t.ctx += JSON.stringify(p.content ?? "").length;
    if (p.type === "assistant" && p.operationType === "Say") t.ctx += String(p.content ?? "").length;
    if (p.type === "sub_agent_start") { const f = join(dir, "sub-executions", `${p.subSessionId}.jsonl`); if (existsSync(f)) t.subs.push(analyzeSub(f, String(p.subAgentName ?? "?"))); }
  }
  // timestamps live on the raw records
  const raw = readFileSync(mf, "utf8").split("\n").filter(Boolean);
  let k = 0;
  for (const l of raw) { if (l.includes('"turn_start"')) { try { const o = JSON.parse(l); if (turns[k]) turns[k]!.start = String(o.timestamp ?? "").slice(0, 16); k++; } catch { /* ignore */ } } }
  return { title: String(meta.title ?? ""), workspace: String((meta.workspacePaths ?? [])[0] ?? ""), model: String(meta.modelId ?? ""), turns };
}

const sessions: { dir: string; mtime: number }[] = [];
for (const ws of readdirSync(ROOT)) {
  const wsDir = join(ROOT, ws);
  if (!statSync(wsDir).isDirectory()) continue;
  for (const s of readdirSync(wsDir)) {
    if (!s.startsWith("sess_")) continue;
    const d = join(wsDir, s);
    if (!existsSync(join(d, "messages.jsonl"))) continue;
    sessions.push({ dir: d, mtime: statSync(join(d, "messages.jsonl")).mtimeMs });
  }
}
sessions.sort((a, b) => b.mtime - a.mtime);
const picked = sessions.map((s) => ({ ...s, a: analyzeSession(s.dir) })).filter((s) => s.a && (!WS || resolve(s.a.workspace) === WS)).slice(0, LAST);

if (opts.json) {
  console.log(JSON.stringify(picked.map((s) => ({ session: s.dir.replace(homedir(), "~"), ...s.a })), null, 1));
  process.exit(0);
}
let grand = 0;
for (const s of picked) {
  const a = s.a!;
  console.log(`\n=== ${s.dir.split("/").pop()}  ${a.workspace.replace(homedir(), "~")}  model=${a.model}`);
  let carried = 0;
  for (const t of a.turns) {
    if (!t.credits && !t.calls) continue;
    const subReq = t.subs.reduce((n, x) => n + x.requests, 0);
    console.log(`\n${t.start}  ${t.credits.toFixed(2).padStart(7)} credits  ${String(t.requests).padStart(4)} requests (${t.calls} main calls${subReq ? ` + ${subReq} in ${t.subs.length} subagent run(s)` : ""})  context carried in: ${kb(carried)}  ${t.credits && t.requests ? `${(t.credits / t.requests).toFixed(3)}/request` : ""}`);
    console.log(`   ${t.user || "(no prompt text)"}`);
    const mix = Object.entries(t.tools).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k}×${n}`).join(" ");
    if (mix) console.log(`   main tools: ${mix}`);
    for (const sub of t.subs) {
      console.log(`   ↳ ${sub.agent} (${sub.model || "?"}): ${sub.requests} requests · context grew to ${kb(sub.final_ctx)} · tool results ${kb(sub.results)} · reasoning out ${kb(sub.reasoning_out)}`);
      const m = Object.entries(sub.mcp).sort((x, y) => y[1].n - x[1].n).map(([k, v]) => `${k}×${v.n}`).join(" ");
      if (m) console.log(`       browser: ${m}`);
      if (sub.reads.length) console.log(`       biggest reads: ${sub.reads.map(([b, p]) => `${kb(b)} ${short(p)}`).join("  ")}`);
    }
    carried += t.ctx;
    grand += t.credits;
  }
}
console.log(`\n${picked.length} session(s), ${grand.toFixed(1)} credits. A request's cost grows with the context it carries — one run per session, and fewer, denser requests, are the levers.`);
