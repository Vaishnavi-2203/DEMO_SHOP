#!/usr/bin/env node
/**
 * kb-brief.ts — build a compact, walk-ready brief from a KB bundle instead of
 * reading whole entries into context.
 *
 * WHY THIS EXISTS
 * ---------------
 * Measured across six tc-explorer runs (2026-08-24): the pre-walk "read the KB
 * first" step pulled 125-171 KB of entry text (~31-43k tokens) into context in
 * the first ~2 minutes. That text was then carried by every one of the 300-767
 * subsequent turns. Peak context reached 232-368k, and ~65-70% of each run's
 * wall clock was model generation rather than tool execution. The pre-check's
 * cost is not its 2-6 minutes of duration — it is the permanent per-turn tax it
 * levies on the rest of the run.
 *
 * A brief keeps what a walk actually uses (the resource path, the verified
 * selectors, one line per known fact/defect) and drops the narrative bodies,
 * which is roughly a 5x cut on a real KB. Anything dropped is still one
 * `--section` call away, so depth is on demand instead of up front.
 *
 * Zero dependencies. Read-only: never writes to the KB.
 *
 * USAGE
 *   node kb-brief.ts --kb <dir> --index
 *   node kb-brief.ts --kb <dir> --screens request-customer-wire,verify-wires
 *   node kb-brief.ts --kb <dir> --screens a,b --missing   # coverage: which have no entry
 *   node kb-brief.ts --kb <dir> --match 'Consumer Remittance|Charge Bearer'
 *   node kb-brief.ts --kb <dir> --locator 'Beneficiary Town'
 *   node kb-brief.ts --kb <dir> --section screen-request-customer-wire 'page 2'
 *
 * OPTIONS
 *   --kb <dir>          KB bundle root (required)
 *   --index             list entries (file, title, resource, size) and stop
 *   --screens <list>    comma-separated slugs/substrings matched against
 *                       filename and title
 *   --missing           with --screens: print JSON {missing:[…], found:{term:[slugs]}}
 *                       — the requested screens the KB has no entry for — and stop
 *   --match <regex>     include entries whose text matches (case-insensitive)
 *   --locator <term>    print only selector-bearing lines mentioning <term>,
 *                       across all entries — the "what is the id for X" lookup
 *   --section <f> <sub> print ONE section verbatim (heading containing <sub>)
 *   --max-bytes <n>     cap total output (default 60000), truncation is stated
 *   --no-facts          selectors only
 *   --no-selectors      facts only
 *   --history           include run-journal sections (walk residue,
 *                       re-verification/pass logs) — skipped by default:
 *                       measured on one product KB they held ~1,000
 *                       lines across 40 sections and pushed one screen's brief
 *                       to 47 KB against 95 KB of entry text (a 51% cut where
 *                       ~80% is the design goal)
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename, relative } from 'node:path';

const argv = process.argv.slice(2);
const flag = (n: string): boolean => argv.includes(n);
const val = <D extends string | null>(n: string, d: D = null as D): string | D => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const val2 = (n: string): [string | null, string | null] => {
  const i = argv.indexOf(n);
  return i >= 0 ? [argv[i + 1] ?? null, argv[i + 2] ?? null] : [null, null];
};

const kb = val('--kb');
if (!kb) {
  console.error('usage: kb-brief.ts --kb <dir> [--index] [--screens a,b] [--match re] [--locator term] [--section <file> <sub>] [--history]');
  process.exit(2);
}

const MAX_BYTES = parseInt(val('--max-bytes') ?? '60000', 10);
const WANT_FACTS = !flag('--no-facts');
const WANT_SELECTORS = !flag('--no-selectors');
const WANT_HISTORY = flag('--history');

/** A line carries a selector if it mentions an id/css/xpath/attribute token. */
const SELECTOR_RE = /`#[A-Za-z][\w-]*|`css=|`\/\/|`\.[A-Za-z][\w-]*`|\[name=|\[id=|\bgetBy\w+\(|`\[data-/;

/**
 * Run-journal section titles — per-run narration, not durable product facts
 * ("Walk residue (2026-08-25, chunks 1-2, …)", "Live re-verification 2026-08-27
 * (…)", "2026-08-24 second pass (…)"). Measured on one product KB:
 * 40 such sections (~1,000 lines) whose selector-bearing prose leaked into
 * every brief. Skipped by default; --history includes them. "Current residue"
 * (the one durable latest-state section) deliberately does NOT match.
 */
const JOURNAL_RE = /^walk residue\b|^live re-verification\b|^re-verification\b|^20\d\d-\d\d-\d\d\b|(?:second|third|fourth|fifth|sixth|seventh) pass|full re-walk|\brelaunch\b/i;

/**
 * Collapse alignment padding. Real KB element tables pad columns to ~1.9K-char
 * lines that are ~80% whitespace/dashes; the brief pays for every byte on every
 * later turn. Meaning survives (a selector with a significant double space is
 * vanishingly rare and normalize-space matching absorbs it); padding does not.
 */
const squeeze = (s: string): string => s.replace(/\s{2,}/g, ' ').replace(/-{4,}/g, '---');

/** Cap one emitted line; the paragraph around a selector is not the selector. */
const clip = (s: string): string => (s.length > 400 ? `${s.slice(0, 400)} …[truncated — pull the section for full text]` : s);

// ---------------------------------------------------------------------------
// load entries
// ---------------------------------------------------------------------------

/**
 * Collect .md files from the bundle root AND one level of subdirectories, so
 * this works on both KB layouts: the flat OKF bundle (screen-<slug>.md at
 * root) and the legacy layout (screens/<slug>.md + product-notes.md). Reading
 * only the root silently reported "1 entry" on a legacy KB — an under-report
 * is worse than an error, because the caller cannot tell it happened.
 */
function collectMarkdown(dir: string, depth = 0): string[] {
  const found: string[] = [];
  for (const f of readdirSync(dir)) {
    if (f.startsWith('.')) continue;
    const path = join(dir, f);
    let st: import('node:fs').Stats;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) {
      if (depth < 1) found.push(...collectMarkdown(path, depth + 1));
      continue;
    }
    if (!f.endsWith('.md')) continue;
    if (f === 'README.md' || f === 'kb-contract.md') continue;
    found.push(path);
  }
  return found;
}

/** Frontmatter keys this tool reads; a KB entry may carry any others. */
interface EntryMeta {
  title?: string;
  resource?: string;
  timestamp?: string;
  type?: string;
  [key: string]: string | undefined;
}

interface Entry {
  file: string;
  slug: string;
  path: string;
  text: string;
  meta: EntryMeta;
  bytes: number;
}

function loadEntries(): Entry[] {
  const out: Entry[] = [];
  for (const path of collectMarkdown(kb!)) {
    const f = basename(path);
    const text = readFileSync(path, 'utf8');
    const fm = /^---\n([\s\S]*?)\n---/.exec(text);
    const meta: EntryMeta = {};
    if (fm) {
      for (const line of fm[1].split('\n')) {
        const m = /^(\w+):\s*(.*)$/.exec(line);
        if (m) meta[m[1]!] = m[2]!.trim();
      }
    }
    const rel = relative(kb!, path);
    out.push({ file: rel, slug: basename(f, '.md'), path, text, meta, bytes: Buffer.byteLength(text) });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

const entries = loadEntries();

// --missing: which requested screens have no KB entry (script generation's
// coverage check). Same matching as --screens: slug or title contains the term.
if (flag('--missing')) {
  const terms = (val('--screens') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!terms.length) {
    console.error('--missing needs --screens a,b');
    process.exit(2);
  }
  const missing: string[] = [];
  const found: Record<string, string[]> = {};
  for (const t of terms) {
    const hits = entries
      .filter((e) => e.slug.toLowerCase().includes(t) || (e.meta.title ?? '').toLowerCase().includes(t))
      .map((e) => e.slug);
    if (hits.length) found[t] = hits;
    else missing.push(t);
  }
  console.log(JSON.stringify({ missing, found }, null, 1));
  process.exit(0);
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

function select() {
  const screens = val('--screens');
  const match = val('--match');
  let sel = entries;
  if (screens) {
    const terms = screens.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    sel = entries.filter((e) =>
      terms.some((t) => e.slug.toLowerCase().includes(t) || (e.meta.title ?? '').toLowerCase().includes(t))
    );
  }
  if (match) {
    const re = new RegExp(match, 'i');
    sel = sel.filter((e) => re.test(e.text));
  }
  return sel;
}

// ---------------------------------------------------------------------------
// output buffer with a hard cap
// ---------------------------------------------------------------------------

let written = 0, truncated = false;
const emit = (s: string): void => {
  if (truncated) return;
  const b = Buffer.byteLength(s) + 1;
  if (written + b > MAX_BYTES) {
    truncated = true;
    console.log(`\n… output capped at --max-bytes ${MAX_BYTES}. Narrow with --screens/--match, or pull one section with --section.`);
    return;
  }
  written += b;
  console.log(s);
};

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

if (flag('--index')) {
  const total = entries.reduce((n, e) => n + e.bytes, 0);
  emit(`# KB index — ${kb}`);
  emit(`${entries.length} entries · ${(total / 1024).toFixed(0)} KB total (reading them all would cost ~${Math.round(total / 4000)}k tokens)\n`);
  for (const e of entries) {
    const heads = (e.text.match(/^#{2,4} /gm) ?? []).length;
    emit(`- **${e.file}** (${(e.bytes / 1024).toFixed(0)} KB, ${heads} sections) — ${e.meta.title ?? ''}`);
    if (e.meta.resource) emit(`    resource: ${e.meta.resource}   verified: ${e.meta.timestamp ?? 'n/a'}`);
  }
  process.exit(0);
}

const [secFile, secSub] = val2('--section');
if (secFile) {
  const e = entries.find((x) => x.slug === secFile || x.file === secFile || x.slug.includes(secFile));
  if (!e) { console.error(`no entry matching '${secFile}'`); process.exit(1); }
  const lines = e.text.split('\n');
  const heads: number[] = [];
  lines.forEach((l, i) => { if (/^#{2,4} /.test(l)) heads.push(i); });
  if (!secSub) {
    emit(`# sections in ${e.file}`);
    for (const i of heads) emit(`  ${lines[i]}`);
    process.exit(0);
  }
  const start = heads.find((i) => lines[i]!.toLowerCase().includes(secSub.toLowerCase()));
  if (start === undefined) {
    emit(`no section matching '${secSub}' in ${e.file}. Sections:`);
    for (const i of heads) emit(`  ${lines[i]}`);
    process.exit(0);
  }
  const end = heads.find((i) => i > start) ?? lines.length;
  emit(`# ${e.file} — section verbatim`);
  for (let i = start; i < end; i++) emit(lines[i]);
  process.exit(0);
}

const locTerm = val('--locator');
if (locTerm) {
  const re = new RegExp(locTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  emit(`# locator lookup — "${locTerm}"`);
  let hits = 0;
  for (const e of entries) {
    const lines = e.text.split('\n').filter((l) => SELECTOR_RE.test(l) && re.test(l));
    if (!lines.length) continue;
    emit(`\n## ${e.file}${e.meta.resource ? ` (${e.meta.resource})` : ''}`);
    for (const l of lines) {
      // Prose/ledger lines can run to thousands of characters; the selector is
      // what the caller asked for, not the paragraph around it.
      emit(clip(squeeze(l.trim())));
      hits++;
    }
  }
  if (!hits) emit('\n(no selector-bearing line mentions that term — the element is unrecorded; capture it on this walk)');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// default: the brief
// ---------------------------------------------------------------------------

const sel = select();
if (!sel.length) {
  console.error('no entries selected — try --index to see what exists');
  process.exit(1);
}

const fullBytes = sel.reduce((n, e) => n + e.bytes, 0);
emit(`# KB brief — ${sel.length} entr${sel.length === 1 ? 'y' : 'ies'}`);
emit(`Facts are one line each; selectors are squeezed (padding collapsed, 400-char cap). Run-journal sections are skipped${WANT_HISTORY ? ' (--history: INCLUDED this time)' : ''}. Full text NOT included — pull a section on demand:`);
emit('`node kb-brief.ts --kb <dir> --section <entry> "<heading substring>"`\n');

for (const e of sel) {
  emit(`\n## ${e.file} — ${e.meta.title ?? ''}`);
  const head = [];
  if (e.meta.resource) head.push(`resource: ${e.meta.resource}`);
  if (e.meta.timestamp) head.push(`verified: ${e.meta.timestamp}`);
  if (head.length) emit(head.join(' · '));

  const lines = e.text.split('\n');

  // nav path is short and always needed
  const navIdx = lines.findIndex((l) => /^#{2,4}\s*Nav path/i.test(l));
  if (navIdx >= 0) {
    for (let i = navIdx + 1; i < Math.min(navIdx + 5, lines.length); i++) {
      if (/^#{2,4} /.test(lines[i])) break;
      if (lines[i].trim()) emit(`nav: ${lines[i].trim()}`);
    }
  }

  if (WANT_FACTS) {
    emit('\nfacts:');
    let journalSkipped = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!/^#{2,4} /.test(lines[i])) continue;
      const heading = lines[i].replace(/^#+\s*/, '').trim();
      if (/^nav path$/i.test(heading)) continue;
      if (!WANT_HISTORY && JOURNAL_RE.test(heading)) { journalSkipped++; continue; }
      let gist = '';
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const t = lines[j].trim();
        if (!t || t.startsWith('|') || t.startsWith('---')) continue;
        if (/^#{2,4} /.test(lines[j])) break;
        gist = t.replace(/\s+/g, ' ').slice(0, 170);
        break;
      }
      emit(`  - ${heading}${gist ? ` :: ${gist}` : ''}`);
    }
    if (journalSkipped) emit(`  - (${journalSkipped} run-journal section${journalSkipped === 1 ? '' : 's'} skipped — durable facts only; --history includes them)`);
  }

  if (WANT_SELECTORS) {
    // Section-aware: selector-bearing prose inside run-journal sections is
    // narration, not the locator record — skipped unless --history.
    const selLines = [];
    let journalSel = 0;
    let inJournal = false;
    for (const l of lines) {
      const h = /^#{2,4}\s*(.*)/.exec(l);
      if (h) inJournal = !WANT_HISTORY && JOURNAL_RE.test(h[1].trim());
      if (!SELECTOR_RE.test(l)) continue;
      if (inJournal) { journalSel++; continue; }
      selLines.push(clip(squeeze(l.trim())));
    }
    if (selLines.length) {
      emit(`\nselectors (${selLines.length} lines, squeezed${journalSel ? `; ${journalSel} in run-journal sections skipped` : ''}):`);
      for (const l of selLines) emit(l);
    } else {
      emit(`\nselectors: none recorded for this entry — capture them on this walk${journalSel ? ` (${journalSel} selector lines exist only in run-journal sections — --history)` : ''}`);
    }
  }
}

const savedPct = fullBytes ? Math.round((1 - written / fullBytes) * 100) : 0;
emit(`\n---\nbrief ${(written / 1024).toFixed(0)} KB vs ${(fullBytes / 1024).toFixed(0)} KB of full entry text (${savedPct}% less context; ~${Math.round((fullBytes - written) / 4000)}k tokens not carried through the run)`);
