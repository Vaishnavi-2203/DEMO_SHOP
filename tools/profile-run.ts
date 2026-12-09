#!/usr/bin/env node
/**
 * profile-run.ts — where did an exploration run's wall clock actually go?
 *
 * Sibling of inspect-agent-run.ts (which answers "is it wedged?"). This one
 * answers "why was it slow?" — and like that one, it STREAMS the transcript
 * instead of reading it into context.
 *
 * It splits a run into three phases and reports the cost of each:
 *
 *   SETUP    t0 -> first browser call     the per-chunk pre-check
 *   WALK     first -> last browser call   the actual exploration
 *   WRAPUP   last browser call -> end     KB write + report authoring
 *
 * and separates TOOL latency (waiting on the product) from everything else
 * (model generation). That gap is the finding: across six runs on 2026-08-24,
 * tool latency was only 30-35% of wall clock — the rest was generation, driven
 * by a context that peaked at 232-368k.
 *
 * Usage:
 *   node profile-run.ts <transcript.jsonl|task-output> [--top 12]
 *   node profile-run.ts <a.jsonl> <b.jsonl> ...        # compare runs
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const topIdx = args.indexOf('--top');
const topN = parseInt(topIdx >= 0 ? (args[topIdx + 1] ?? '12') : '12', 10);
// skip both the flag and its value when collecting transcript paths
const files = args.filter((a, i) => !a.startsWith('--') && !(topIdx >= 0 && i === topIdx + 1));

if (!files.length) {
  console.error('usage: profile-run.ts <transcript.jsonl> [more.jsonl ...] [--top N]');
  process.exit(2);
}

const min = (ms: number): string => (ms / 60000).toFixed(1);

interface RunProfile {
  total: number; setup: number; walk: number; wrap: number;
  genMs: number; peakCtx: number; readBytes: number;
}

async function profile(file: string): Promise<RunProfile> {
  const rl = createInterface({ input: createReadStream(file) });
  const calls = new Map();
  const perTool = new Map();
  let t0: number | null = null, tEnd: number | null = null;
  let firstBrowser: number | null = null, lastBrowser: number | null = null;
  let outTokens = 0, peakCtx = 0, assistantMsgs = 0, thinking = 0, logins = 0;
  let setupToolCalls = 0, readBytes = 0;

  await new Promise((resolve) => {
    rl.on('line', (line) => {
      let j; try { j = JSON.parse(line); } catch { return; }
      const ts = j.timestamp ? Date.parse(j.timestamp) : null;
      if (ts) { if (t0 === null) t0 = ts; tEnd = ts; }
      if (j.type === 'assistant') {
        assistantMsgs++;
        const u = j.message?.usage;
        if (u) { outTokens += u.output_tokens ?? 0; peakCtx = Math.max(peakCtx, u.cache_read_input_tokens ?? 0); }
      }
      const content = j.message?.content;
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c.type === 'thinking') thinking++;
        if (c.type === 'tool_use') {
          calls.set(c.id, { name: c.name, ts });
          if (firstBrowser === null && !c.name.includes('browser_')) setupToolCalls++;
          if (c.name.includes('browser_')) {
            if (firstBrowser === null) firstBrowser = ts;
            lastBrowser = ts;
            if (c.name.includes('navigate') && /login/i.test(JSON.stringify(c.input ?? {}))) logins++;
          }
        }
        if (c.type === 'tool_result') {
          const call = calls.get(c.tool_use_id);
          const name = call?.name ?? 'unknown';
          const bytes = JSON.stringify(c.content ?? '').length;
          const e = perTool.get(name) ?? { n: 0, bytes: 0, ms: 0 };
          e.n++; e.bytes += bytes; e.ms += call?.ts && ts ? ts - call.ts : 0;
          perTool.set(name, e);
          if (name === 'Read') readBytes += bytes;
        }
      }
    });
    rl.on('close', resolve);
  });

  const total = (tEnd ?? 0) - (t0 ?? 0);
  const setup = firstBrowser ? firstBrowser - (t0 ?? 0) : total;
  const walk = firstBrowser && lastBrowser ? lastBrowser - firstBrowser : 0;
  const wrap = lastBrowser ? (tEnd ?? 0) - lastBrowser : 0;
  let toolMs = 0, browserMs = 0;
  for (const [name, e] of perTool) { toolMs += e.ms; if (name.includes('browser_')) browserMs += e.ms; }
  const genMs = Math.max(0, total - toolMs);

  console.log(`\n=== ${file.split('/').pop()} ===`);
  console.log(`total ${min(total)} min   SETUP ${min(setup)} (${setupToolCalls} pre-walk tool calls) · WALK ${min(walk)} · WRAPUP ${min(wrap)}`);
  console.log(`tool latency ${min(toolMs)} min (${Math.round((toolMs / total) * 100)}%, of which browser ${min(browserMs)})  |  model generation ~${min(genMs)} min (${Math.round((genMs / total) * 100)}%)`);
  console.log(`assistant msgs ${assistantMsgs} · thinking blocks ${thinking} · output ${(outTokens / 1000).toFixed(0)}k tokens · PEAK CONTEXT ${(peakCtx / 1000).toFixed(0)}k`);
  console.log(`KB/file Read payload ${(readBytes / 1024).toFixed(0)} KB (~${Math.round(readBytes / 4000)}k tokens carried by every later turn) · login navigations ${logins}`);
  const rows = [...perTool.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, topN);
  console.log('top tools by result payload:');
  for (const [name, e] of rows) {
    console.log(`   ${name.replace('mcp__playwright__', '').padEnd(24)} n=${String(e.n).padStart(4)}  payload=${String((e.bytes / 1024).toFixed(0)).padStart(5)} KB  latency=${min(e.ms).padStart(5)} min`);
  }
  return { total, setup, walk, wrap, genMs, peakCtx, readBytes };
}

const results: RunProfile[] = [];
for (const f of files) results.push(await profile(f));

if (results.length > 1) {
  const sum = (k: keyof RunProfile): number => results.reduce((n, r) => n + r[k], 0);
  console.log(`\n=== across ${results.length} runs ===`);
  console.log(`total ${min(sum('total'))} min · SETUP ${min(sum('setup'))} (${Math.round((sum('setup') / sum('total')) * 100)}%) · WRAPUP ${min(sum('wrap'))} (${Math.round((sum('wrap') / sum('total')) * 100)}%)`);
  console.log(`model generation ~${Math.round((sum('genMs') / sum('total')) * 100)}% of wall clock · mean peak context ${(sum('peakCtx') / results.length / 1000).toFixed(0)}k · mean Read payload ${(sum('readBytes') / results.length / 1024).toFixed(0)} KB`);
}
