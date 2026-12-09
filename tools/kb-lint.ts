#!/usr/bin/env node
/**
 * kb-lint.ts — mechanical gate for KB hygiene: durable facts in, run
 * narration out.
 *
 * WHY THIS EXISTS
 * ---------------
 * The explorer agent's KB-write rules already say it ("a pass that confirms
 * existing knowledge does NOT get its own section", "never put run artifacts
 * in the KB") — but an instruction without a gate does not hold. Measured on
 * one product KB (2026-09-11, 49 commits in): 40 run-journal
 * sections (~1,000 lines) had accreted across the screen entries, one entry
 * had reached 96 KB / 27 sections, and element tables were padded to
 * ~1.9K-char lines — pushing that screen's kb-brief to 47 KB against a ~10 KB
 * durable core. Every walk and every generation run paid for that on every
 * turn. This linter turns the instruction into a check the close-out step
 * runs BEFORE committing a KB write.
 *
 * Zero dependencies. Read-only. Works on both KB layouts (flat OKF bundle,
 * legacy screens/ + product-notes.md).
 *
 * RULES
 *   journal-section   FAIL  section title is per-run narration ("Walk residue
 *                           (2026-…)", "Live re-verification …", "2026-… second
 *                           pass …"). The sanctioned form is ONE "Current
 *                           residue" section holding latest state only.
 *   multiple-residue  FAIL  more than one residue-titled section in an entry.
 *   index-mismatch    FAIL  OKF bundle only: entry file not listed in index.md,
 *                           or index.md lists a file that does not exist.
 *   oversize-entry    WARN >30 KB (FAIL >60 KB): the entry has stopped being a
 *                           reference card. Split it or compact it.
 *   padded-line       WARN  a line >400 chars — alignment padding or run-on
 *                           prose; both defeat the brief and the diff.
 *   reconfirm-pileup  WARN  "reconfirm" appears >5 times in one entry —
 *                           confirmations belong in a last-reconfirmed date on
 *                           the existing fact, not appended narratives.
 *
 * --since <rev>  (use it on every run: <rev> = the KB HEAD recorded at preflight)
 *   A finding counts only if it did not already exist at <rev>. The same rules
 *   run over <rev>'s files, read straight from git objects (`git show
 *   <rev>:<file>`); findings present there print as BASE — pre-existing debt,
 *   not this run's to fix — and never set the exit code. Matching is by
 *   finding, not by file: a run that edits a file which already carries an old
 *   FAIL is not blamed for it, and a NEW diary section it adds to any file
 *   still fails. WHY: one product KB carried 4 FAILs on main, so the plain
 *   gate exited 1 on EVERY run and each agent had to improvise proof that the
 *   FAILs were not its own. On 2026-09-23 one did that with
 *   `git checkout <parent> -- .` in the live clone, which silently rewrote the
 *   run's just-committed files back to their old versions (run
 *   sg-20260923-133615-f51c). Reads git objects only; never touches the
 *   working tree or the index.
 *
 * USAGE
 *   node kb-lint.ts <kb-dir> [--since <rev>] [--strict] [--warn-kb 30] [--fail-kb 60] [--max-line 400]
 *
 * Exit: 0 clean (warnings allowed unless --strict) · 1 findings · 2 usage.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const kb = argv[0];
if (!kb || kb.startsWith('--')) {
  console.error('usage: kb-lint.ts <kb-dir> [--since <rev>] [--strict] [--warn-kb 30] [--fail-kb 60] [--max-line 400]');
  process.exit(2);
}
const flag = (n: string): boolean => argv.includes(n);
const val = <D extends string | null>(n: string, d: D): string | D => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const STRICT = flag('--strict');
const WARN_KB = parseInt(val('--warn-kb', '30'), 10);
const FAIL_KB = parseInt(val('--fail-kb', '60'), 10);
const MAX_LINE = parseInt(val('--max-line', '400'), 10);
const SINCE = val('--since', null);

const git = (...a: string[]): string => execFileSync('git', ['-C', kb, ...a], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/**
 * The KB's .md entries as they were at `rev`, read from git objects — never
 * from the working tree. Same selection as collectMarkdown (root + one level).
 * null = no --since (every finding counts, the pre-existing behaviour).
 */
/** One KB entry as this linter sees it: a path and its text. */
interface LintEntry {
  file: string;
  text: string;
}

function baselineEntries(rev: string | null): LintEntry[] | null {
  if (!rev) return null;
  try {
    git('rev-parse', '--verify', '--quiet', `${rev}^{commit}`);
  } catch {
    console.error(`--since ${rev}: not a commit in ${kb}`);
    process.exit(2);
  }
  return git('ls-tree', '-r', '--name-only', rev)
    .split('\n')
    .filter((f) => f.endsWith('.md') && f.split('/').length <= 2)
    .filter((f) => !['README.md', 'kb-contract.md'].includes(basename(f)) && !basename(f).startsWith('.'))
    .map((file) => ({ file, text: git('show', `${rev}:${file}`) }));
}

/** Same contract as kb-brief.ts JOURNAL_RE — keep the two in sync. */
const JOURNAL_RE = /^walk residue\b|^live re-verification\b|^re-verification\b|^20\d\d-\d\d-\d\d\b|(?:second|third|fourth|fifth|sixth|seventh) pass|full re-walk|\brelaunch\b/i;
const RESIDUE_TITLE_RE = /\bresidue\b/i;

/** Root + one level of subdirectories — both KB layouts (see kb-brief.ts). */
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

/**
 * Every rule, over a list of { file, text } entries. Run once on the working
 * tree and, with --since, once on the baseline — so both sides are judged by
 * exactly the same code.
 */
type Severity = 'FAIL' | 'WARN';

interface Finding {
  sev: Severity;
  file: string;
  line: number;
  rule: string;
  note: string;
  /** The other file an index-mismatch concerns, else null. */
  about: string | null;
}

function lintEntries(entries: LintEntry[]): Finding[] {
  const findings: Finding[] = [];
  const add = (
    sev: Severity,
    file: string,
    line: number,
    rule: string,
    note: string,
    about: string | null = null,
  ): number => findings.push({ sev, file, line, rule, note, about });

  for (const { file, text } of entries) {
    const bytes = Buffer.byteLength(text);
    const lines = text.split('\n');
    const isIndex = basename(file) === 'index.md';

    // oversize-entry
    if (!isIndex) {
      if (bytes > FAIL_KB * 1024) {
        add('FAIL', file, 1, 'oversize-entry', `${(bytes / 1024).toFixed(0)} KB (>fail ${FAIL_KB} KB) — compact or split`);
      } else if (bytes > WARN_KB * 1024) {
        add('WARN', file, 1, 'oversize-entry', `${(bytes / 1024).toFixed(0)} KB (>warn ${WARN_KB} KB) — this has stopped being a reference card`);
      }
    }

    // journal-section + multiple-residue
    let residueCount = 0;
    lines.forEach((l, i) => {
      const h = /^#{2,4}\s+(.*)/.exec(l);
      if (!h) return;
      const title = h[1]!.trim();
      if (RESIDUE_TITLE_RE.test(title)) residueCount++;
      if (JOURNAL_RE.test(title)) {
        add('FAIL', file, i + 1, 'journal-section', `"${title.slice(0, 80)}" — per-run narration; fold the durable fact into its section (dated), keep residue in ONE "Current residue"`, title);
      }
    });
    if (residueCount > 1) {
      add('FAIL', file, 1, 'multiple-residue', `${residueCount} residue sections — one "Current residue" (latest state) is the contract`);
    }

    // padded-line (skip the index — its table is generated)
    if (!isIndex) {
      let padded = 0, first = 0;
      lines.forEach((l, i) => {
        if (l.length > MAX_LINE) { padded++; if (!first) first = i + 1; }
      });
      if (padded) add('WARN', file, first, 'padded-line', `${padded} line${padded === 1 ? '' : 's'} >${MAX_LINE} chars — collapse table padding / split prose`);
    }

    // reconfirm-pileup
    const rc = (text.match(/reconfirm/gi) ?? []).length;
    if (rc > 5) add('WARN', file, 1, 'reconfirm-pileup', `"reconfirm" ×${rc} — update the fact's last-reconfirmed date instead of appending narratives`);
  }

  // index-mismatch — OKF bundles only (an index.md at the root)
  const index = entries.find((e) => e.file === 'index.md');
  if (index) {
    const entryFiles = entries.filter((e) => e !== index).map((e) => basename(e.file));
    for (const f of entryFiles) {
      if (!index.text.includes(f)) add('FAIL', 'index.md', 1, 'index-mismatch', `${f} exists but is not listed in index.md`, f);
    }
    for (const m of index.text.matchAll(/([A-Za-z0-9][\w.-]*\.md)/g)) {
      const named = m[1]!;
      if (named === 'index.md' || named === 'README.md' || named === 'kb-contract.md') continue;
      if (!entryFiles.includes(named)) add('FAIL', 'index.md', 1, 'index-mismatch', `index.md lists ${named} but the file does not exist`, named);
    }
  }
  return findings;
}

/**
 * A finding's identity across versions: file + rule + what it is about
 * (the heading for a journal section, the named file for an index mismatch).
 * Deliberately NOT the line number or a size/count — a run that adds lines
 * above an old finding, or grows an already-oversize entry, has not created it.
 */
const identity = (f: Finding): string => `${f.file}\u0000${f.rule}\u0000${f.about ?? ''}`;

const files = collectMarkdown(kb);
if (!files.length) {
  console.error(`no .md entries under ${kb}`);
  process.exit(2);
}
const findings = lintEntries(files.map((path) => ({ file: relative(kb, path) || basename(path), text: readFileSync(path, 'utf8') })));
const baseline = baselineEntries(SINCE);
const BASE_IDS = baseline ? new Set(lintEntries(baseline).map(identity)) : null;

// report — with --since, findings that already existed at <rev> are BASE
const inScope = (f: Finding): boolean => !BASE_IDS || !BASE_IDS.has(identity(f));
const own = findings.filter(inScope);
const base = findings.filter((f) => !inScope(f));
const order = (a: Finding, b: Finding): number => (a.sev === b.sev ? a.file.localeCompare(b.file) : a.sev === 'FAIL' ? -1 : 1);
for (const f of own.sort(order)) console.log(`${f.sev}  ${f.file}:${f.line}  ${f.rule} — ${f.note}`);
for (const f of base.sort(order)) console.log(`BASE  ${f.file}:${f.line}  ${f.rule} (${f.sev}, already present at ${SINCE}) — ${f.note}`);
const fails = own.filter((f) => f.sev === 'FAIL').length;
const warns = own.length - fails;
const baseNote = BASE_IDS ? ` · ${base.length} BASE (already present at ${SINCE} — never this run's exit code)` : '';
console.log(`\n${files.length} entries scanned · ${fails} FAIL · ${warns} WARN${baseNote}${STRICT && warns ? ' (--strict: warnings fail)' : ''}`);
process.exit(fails || (STRICT && warns) ? 1 : 0);
