#!/usr/bin/env node
/**
 * inspect-agent-run.ts — diagnose a stalled / killed / failed subagent WITHOUT
 * reading its transcript into context.
 *
 * A subagent transcript is a large JSONL file; reading it whole overflows the
 * caller's context. This streams it and prints only: the last N tool events,
 * the largest gaps between events, whether the FINAL tool result succeeded, and
 * (optionally) every id matching a pattern — enough to answer the only two
 * questions that matter after a stall:
 *
 *   1. Is anything wedged?  (a tool call that never returned)
 *   2. What did it already do?  (records created, files written)
 *
 * Recommendation logic:
 *   - last event is a RETURNED tool result, no long unterminated call
 *       -> STREAM STALL: the agent's context is intact. RESUME it (SendMessage)
 *          rather than relaunching; relaunching orphans its in-flight work.
 *   - a tool call with no matching result (or a huge gap before the end)
 *       -> WEDGED CALL: relaunch fresh, and pass forward the ids/files below so
 *          the new run neither duplicates nor orphans that work.
 *
 * Usage:
 *   node inspect-agent-run.ts <transcript.output> [--tail 10] [--grep '\b87[0-9]{3}\b']
 */

import { createReadStream, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const file = args[0];
if (!file) {
  console.error("usage: node inspect-agent-run.ts <transcript.output> [--tail N] [--grep '<regex>']");
  process.exit(2);
}
const opt = <D extends string | null>(n: string, d: D): string | D => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const tailN = parseInt(opt('--tail', '10'), 10);
const grepArg = opt('--grep', null);
const grepRe = grepArg ? new RegExp(grepArg, 'g') : null;

const events = [];            // {ts, kind, detail}
const matches = new Map();    // grep hit -> count
let lines = 0, parsed = 0;

const rl = createInterface({ input: createReadStream(realpathSync(file)), crlfDelay: Infinity });
for await (const line of rl) {
  lines++;
  if (grepRe) for (const m of line.matchAll(grepRe)) matches.set(m[0], (matches.get(m[0]) ?? 0) + 1);
  const t = line.trim();
  if (!t.startsWith('{')) continue;
  let o;
  try { o = JSON.parse(t); } catch { continue; }
  parsed++;
  const ts = o.timestamp ?? o.ts ?? null;
  const content = o.message?.content;
  if (!Array.isArray(content)) continue;
  for (const c of content) {
    if (c?.type === 'tool_use') {
      const hint = String(c.input?.element ?? c.input?.url ?? c.input?.command ?? c.input?.file_path ?? '').slice(0, 60);
      events.push({ ts, kind: 'CALL', detail: `${c.name} ${hint}`.trim(), id: c.id });
    } else if (c?.type === 'tool_result') {
      const s = String(typeof c.content === 'string' ? c.content : JSON.stringify(c.content) ?? '').replace(/\s+/g, ' ').slice(0, 70);
      events.push({ ts, kind: 'RESULT', detail: s, id: c.tool_use_id });
    }
  }
}

const secs = (a: string, b: string): number | null => {
  const ta = Date.parse(a), tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) ? (tb - ta) / 1000 : null;
};

console.log(`transcript: ${lines} lines, ${parsed} json records, ${events.length} tool events`);

const gaps = [];
for (let i = 1; i < events.length; i++) {
  const g = secs(events[i - 1].ts, events[i].ts);
  if (g !== null) gaps.push({ g, before: events[i - 1], after: events[i] });
}
gaps.sort((a, b) => b.g - a.g);
console.log('\nlargest gaps between tool events:');
for (const { g, before, after } of gaps.slice(0, 3)) {
  console.log(`  ${g.toFixed(0).padStart(6)}s  after ${before.kind}: ${before.detail.slice(0, 60)}`);
  console.log(`            then  ${after.kind}: ${after.detail.slice(0, 60)}`);
}

console.log(`\nlast ${tailN} tool events:`);
for (const e of events.slice(-tailN)) {
  console.log(`  ${String(e.ts ?? '').slice(11, 19)} ${e.kind.padEnd(6)} ${e.detail.slice(0, 78)}`);
}

// unterminated calls = CALL ids with no matching RESULT id
const resultIds = new Set(events.filter((e) => e.kind === 'RESULT').map((e) => e.id));
const orphanCalls = events.filter((e) => e.kind === 'CALL' && e.id && !resultIds.has(e.id));
const last = events.at(-1);

console.log('\ndiagnosis:');
if (orphanCalls.length > 0) {
  console.log(`  ${orphanCalls.length} tool call(s) never returned — WEDGED CALL:`);
  for (const c of orphanCalls.slice(-3)) console.log(`    ${String(c.ts ?? '').slice(11, 19)} ${c.detail.slice(0, 70)}`);
  console.log('  -> RELAUNCH fresh; pass forward the ids/files below so work is not duplicated or orphaned.');
} else if (last?.kind === 'RESULT') {
  console.log('  final event is a RETURNED tool result; no unterminated calls — STREAM STALL.');
  console.log('  -> RESUME this agent (SendMessage) — its context is intact. Relaunching orphans in-flight work.');
} else {
  console.log('  ends on a CALL with no result recorded — treat as WEDGED and relaunch.');
}

if (grepRe) {
  const hits = [...matches.entries()].sort((a, b) => b[1] - a[1]);
  console.log(`\nids matching ${grepRe} (${hits.length} distinct):`);
  console.log('  ' + hits.map(([k, n]) => `${k}(${n})`).join(' '));
}
