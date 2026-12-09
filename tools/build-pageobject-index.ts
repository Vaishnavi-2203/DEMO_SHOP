#!/usr/bin/env node
/**
 * build-pageobject-index.ts — persisted reuse index for a Playwright-TS
 * automation repo: page-object classes, methods, locator fields, fixtures.
 *
 * WHY: reuse-first generation needs "does a page object / method / locator
 * field for X already exist" to be a lookup, not a whole-repo grep held in
 * context. This builds the inventory ONCE into <repo>/.index/pageobjects.json
 * and gives the agent query modes.
 *
 * What it records (per prettier-formatted source, 2-space members):
 *   - exported classes (page objects, components, helpers) with their file:line
 *   - class members: methods/getters (name, args, visibility, action hash) and
 *     fields (locator-like when the initializer touches this.page/locator/getBy,
 *     or when declared `x: Locator;` and assigned in the constructor)
 *   - locator constants: `export const MAP = { KEY: 'css=…' }` maps and
 *     `export const X = '#id'` strings whose value looks like a selector
 *   - exported top-level functions
 *   - custom fixture names (object keys with function values in fixtures/ files)
 *
 * Zero dependencies (node:fs/path/crypto/child_process only). Heuristic
 * line-based parsing tuned to prettier output — good enough for reuse lookup,
 * NOT a compiler. The index is DERIVED, never hand-edited (rule 10).
 *
 * Usage (from anywhere):
 *   node build-pageobject-index.ts <repo> [--roots src] [--out .index/pageobjects.json]
 *   node build-pageobject-index.ts <repo> --check           # exit 0 fresh, 3 stale/missing
 *   node build-pageobject-index.ts <repo> --exists "<name>" # class, method, Class.method or field; case-insensitive
 *   node build-pageobject-index.ts <repo> --find "<words>"  # ranked candidates
 *   node build-pageobject-index.ts <repo> --same-actions "<Class.method>"  # semantic duplicates
 *   node build-pageobject-index.ts <repo> --dupes           # method names defined in >1 class
 */

import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import type { IndexRecord, Layer, PageObjectIndex, RecordKind } from './types.ts';
import { execFileSync } from 'node:child_process';

// ── args ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const repo = argv[0];
if (!repo || repo.startsWith('--')) {
  console.error(
    'usage: node build-pageobject-index.ts <repo-root> [--check|--exists <n>|--find <s>|--same-actions <n>|--dupes] [--roots a,b] [--out path]'
  );
  process.exit(2);
}
const flag = <D extends string | null>(name: string, dflt: D): string | D => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const has = (name: string): boolean => argv.includes(name);
const roots = flag('--roots', 'src')
  .split(',')
  .map((r) => r.trim())
  .filter(Boolean);
const outRel = flag('--out', join('.index', 'pageobjects.json'));
const outPath = isAbsolute(outRel) ? outRel : join(repo, outRel);

// ── discovery ────────────────────────────────────────────────────────────────
function walkTs(dir: string, acc: string[] = []): string[] {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkTs(p, acc);
    else if (
      e.isFile() &&
      e.name.endsWith('.ts') &&
      !e.name.endsWith('.d.ts') &&
      !e.name.endsWith('.spec.ts') &&
      !e.name.endsWith('.test.ts')
    )
      acc.push(p);
  }
  return acc;
}

/** Layer from path — logical names, not directory names (rule 10). */
function layerOf(relPath: string): Layer {
  const p = relPath.toLowerCase().replaceAll('\\', '/');
  if (p.includes('fixtures/') || /fixtures?\.ts$/.test(p)) return 'fixtures';
  if (p.includes('pages/')) return 'pages';
  if (p.includes('utils/') || p.includes('utilities/')) return 'utils';
  return 'other';
}

const CLASS_RE = /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const FUNC_RE = /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
const MEMBER_INDENT_RE = /^ {2}(?! )/; // prettier: class members sit at exactly 2 spaces
const METHOD_RE =
  /^ {2}(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:override\s+)?(?:readonly\s+)?(?:async\s+)?(get\s+|set\s+)?(#?[A-Za-z_$][\w$]*)\s*[(<]/;
const FIELD_RE =
  /^ {2}(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:override\s+)?(?:readonly\s+)?(#?[A-Za-z_$][\w$]*)(?:\s*:\s*[^=;]+)?\s*=\s*(.+)$/;
const FIXTURE_RE = /^ {2}(#?[A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?[([{]/;
const LOCATOR_HINT_RE = /this\.page\b|\.locator\(|\.getBy[A-Z]|\.frameLocator\(/;
// `private readonly x: Locator;` — declared without a value, assigned in the constructor
const DECL_RE =
  /^ {2}(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:override\s+)?(?:readonly\s+)?(#?[A-Za-z_$][\w$]*)[!?]?\s*:\s*([^=;]+);\s*$/;
const LOCATOR_TYPE_RE = /\b(?:Frame)?Locator\b/;
const CTOR_ASSIGN_RE = /^\s+this\.(#?[A-Za-z_$][\w$]*)\s*=\s*(.*)$/;
// locator constants: `export const MAP = {` … `KEY: 'css=…',` … `};` and `export const X = '#id';`
const CONST_OBJ_RE = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{\s*$/;
const CONST_STR_RE = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(['"`])(.*)\2;?\s*$/;
const MAP_ENTRY_RE = /^\s+([A-Za-z_$][\w$]*)\s*:\s*(['"`])(.*)\2,?\s*$/;
const MAP_KEY_ONLY_RE = /^\s+([A-Za-z_$][\w$]*)\s*:\s*$/;
const MAP_VALUE_RE = /^\s+(['"`])(.*)\1,?\s*$/;
const SELECTOR_RE = /^(?:css=|xpath=|text=|id=|role=|\/\/|\(\/\/|[#[]|\.[A-Za-z_-]|[a-z][\w-]*(?:[#[]|\.[A-Za-z_-]|:(?! )))/i;
// …but not a URL, a file path or name, a version, or a sentence
const NOT_SELECTOR_RE = /^[a-z][\w+.-]*:\/\/|^\.{1,2}\/|^v?\d+(?:\.\d+)+$|\.(?:txt|csv|json|xlsx?|pdf|png|jpe?g|log|html?|zip|ts|js)$/i;
const looksLikeSelector = (s: string): boolean => SELECTOR_RE.test(s) && !NOT_SELECTOR_RE.test(s);
const clip = (s: string): string => (s.length > 120 ? s.slice(0, 120) + ' …' : s);

const visibilityOf = (line: string, name: string): 'private' | 'public' =>
  /^\s*(?:private|protected)\s/.test(line) || name.startsWith('#') ? 'private' : 'public';

/** Split an args string on top-level commas (ignores nesting in (), [], {}, <>). */
function splitArgs(raw: string): string[] {
  const out: string[] = [];
  let depth = 0,
    cur = '';
  for (const ch of raw) {
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const parenDelta = (s: string): number => (s.match(/\(/g) ?? []).length - (s.match(/\)/g) ?? []).length;

/**
 * Parse one TS file into records. Heuristics assume prettier formatting:
 * top-level declarations at column 0, class members at 2 spaces, member
 * bodies/continuations deeper. A class ends at the first `}` at column 0.
 */
function parseFile(absPath: string, relPath: string): IndexRecord[] {
  const lines = readFileSync(absPath, 'utf-8').split(/\r?\n/);
  const layer = layerOf(relPath);
  const isFixtureFile = layer === 'fixtures';
  const out: IndexRecord[] = [];
  let currentClass: string | null = null;
  /**
   * Method being accumulated. `openParens` / `rawArgs` are transient parse
   * state for a signature spanning several lines; both are deleted before the
   * record is emitted, which is why they are optional here.
   */
  type PendingMethod = IndexRecord & {
    body?: string[];
    openParens?: number;
    rawArgs?: string;
  };
  let method: PendingMethod | null = null;
  let ctor: { pending: { name: string; text: string } | null } | null = null;
  let constMap: { name: string; key: string | null } | null = null;

  const locatorConst = (name: string, value: string, i: number): number =>
    out.push({
      kind: 'locator',
      name,
      class: null,
      key: name.toLowerCase(),
      file: relPath,
      line: i + 1,
      layer,
      locator_like: true,
      init: clip(value),
    });

  // `this.x = …;` in the constructor gives a declared field its initializer
  const assignInit = ({ name, text }: { name: string; text: string }): void => {
    const value = text.trim().replace(/;$/, '');
    const field = out.find((r) => r.kind === 'field' && r.class === currentClass && r.name === name);
    if (!field || field.init) return;
    field.init = clip(value);
    if (!field.type) field.locator_like = LOCATOR_HINT_RE.test(value);
  };

  const flushMethod = (): void => {
    if (!method) return;
    const calls: string[] = [];
    const fields = new Set<string>();
    for (const b of method.body ?? []) {
      const t = b.trim();
      if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      for (const m of t.matchAll(/\.(#?[A-Za-z_$][\w$]*)\(/g)) calls.push(m[1]!.toLowerCase());
      for (const m of t.matchAll(/this\.(#?[A-Za-z_$][\w$]*)/g)) fields.add(m[1]!);
    }
    method.steps = calls.length;
    method.action_hash = createHash('sha256')
      .update(calls.join('|') + '||' + [...fields].sort().join(','))
      .digest('hex')
      .slice(0, 16);
    delete method.body;
    delete method.openParens;
    out.push(method);
    method = null;
  };

  lines.forEach((line, i) => {
    // top-level boundaries
    if (/^\S/.test(line)) {
      const obj = CONST_OBJ_RE.exec(line);
      if (obj && !currentClass) {
        constMap = { name: obj[1]!, key: null };
        return;
      }
      const str = CONST_STR_RE.exec(line);
      if (str && !currentClass) {
        if (looksLikeSelector(str[3])) locatorConst(str[1], str[3], i);
        return;
      }
      const cls = CLASS_RE.exec(line);
      if (cls) {
        flushMethod();
        currentClass = cls[1];
        out.push({
          kind: 'class',
          name: cls[1],
          class: null,
          key: cls[1].toLowerCase(),
          file: relPath,
          line: i + 1,
          layer,
        });
        return;
      }
      const fn = FUNC_RE.exec(line);
      if (fn) {
        flushMethod();
        const rawArgs =
          line.slice(
            line.indexOf('(') + 1,
            line.lastIndexOf(')') > line.indexOf('(') ? line.lastIndexOf(')') : undefined
          ) ?? '';
        out.push({
          kind: 'function',
          name: fn[1],
          class: null,
          key: fn[1].toLowerCase(),
          file: relPath,
          line: i + 1,
          layer,
          visibility: 'public',
          args: splitArgs(rawArgs),
        });
        return;
      }
      if (line.startsWith('}')) {
        flushMethod();
        currentClass = null;
        ctor = null;
        constMap = null;
      }
      return;
    }

    if (constMap && !currentClass) {
      const entry = MAP_ENTRY_RE.exec(line);
      if (entry) {
        if (looksLikeSelector(entry[3]!)) locatorConst(`${constMap.name}.${entry[1]}`, entry[3]!, i);
        constMap.key = null;
        return;
      }
      const keyOnly = MAP_KEY_ONLY_RE.exec(line);
      if (keyOnly) {
        constMap.key = keyOnly[1]!;
        return;
      }
      const value = MAP_VALUE_RE.exec(line);
      if (value && constMap.key && looksLikeSelector(value[2]!))
        locatorConst(`${constMap.name}.${constMap.key}`, value[2]!, i);
      constMap.key = null;
      return;
    }

    // fixture keys (object-literal function values in fixtures files, e.g. test.extend({...}))
    if (isFixtureFile && !currentClass && FIXTURE_RE.test(line) && !METHOD_RE.test(line)) {
      const name = FIXTURE_RE.exec(line)![1]!;
      out.push({
        kind: 'fixture',
        name,
        class: null,
        key: name.toLowerCase(),
        file: relPath,
        line: i + 1,
        layer,
      });
      return;
    }

    if (!currentClass) return;

    if (MEMBER_INDENT_RE.test(line)) {
      if (ctor && line.trim().startsWith(')')) return; // end of a multi-line constructor signature
      flushMethod();
      ctor = null;
      const m = METHOD_RE.exec(line);
      if (m && m[2] === 'constructor') {
        ctor = { pending: null };
        return;
      }
      if (m && m[2] !== 'constructor') {
        const name = m[2];
        const rawArgs = line.slice(line.indexOf('(') + 1);
        method = {
          kind: m[1] ? 'getter' : 'method',
          name,
          class: currentClass,
          key: `${currentClass}.${name}`.toLowerCase(),
          file: relPath,
          line: i + 1,
          layer,
          visibility: visibilityOf(line, name),
          args: [],
          rawArgs,
          openParens: 1 + parenDelta(rawArgs),
          body: [],
        };
        if (method.openParens! <= 0) {
          method.args = splitArgs(method.rawArgs!.slice(0, method.rawArgs!.lastIndexOf(')')));
          delete method.rawArgs;
        }
        return;
      }
      const f = FIELD_RE.exec(line);
      if (f) {
        const init = f[2].trim();
        out.push({
          kind: 'field',
          name: f[1],
          class: currentClass,
          key: `${currentClass}.${f[1]}`.toLowerCase(),
          file: relPath,
          line: i + 1,
          layer,
          visibility: visibilityOf(line, f[1]),
          locator_like: LOCATOR_HINT_RE.test(init),
          init: init.length > 120 || parenDelta(init) > 0 ? init.slice(0, 120) + ' …' : init,
        });
        return;
      }
      const d = DECL_RE.exec(line);
      if (d) {
        const type = d[2].trim();
        out.push({
          kind: 'field',
          name: d[1],
          class: currentClass,
          key: `${currentClass}.${d[1]}`.toLowerCase(),
          file: relPath,
          line: i + 1,
          layer,
          visibility: visibilityOf(line, d[1]),
          type,
          locator_like: LOCATOR_TYPE_RE.test(type),
          init: undefined,
        });
      }
      return;
    }

    // constructor body: `this.x = …;` (possibly wrapped over several lines)
    if (ctor) {
      if (ctor.pending) ctor.pending.text += ' ' + line.trim();
      else {
        const a = CTOR_ASSIGN_RE.exec(line);
        if (a) ctor.pending = { name: a[1], text: a[2] };
      }
      if (ctor.pending && /;\s*$/.test(ctor.pending.text)) {
        assignInit(ctor.pending);
        ctor.pending = null;
      }
      return;
    }

    // continuation lines (indent >= 4): finish a multi-line signature, then body
    if (method) {
      if (method.rawArgs !== undefined) {
        method.rawArgs += ' ' + line.trim();
        method.openParens! += parenDelta(line);
        if (method.openParens! <= 0) {
          method.args = splitArgs(method.rawArgs!.slice(0, method.rawArgs!.lastIndexOf(')')));
          delete method.rawArgs;
        }
        return;
      }
      method.body!.push(line);
    }
  });
  flushMethod();
  return out;
}

// ── fingerprint (staleness detection) ────────────────────────────────────────
function fingerprint(files: string[]): PageObjectIndex['fingerprint'] {
  let newest = 0;
  for (const f of files) {
    try {
      newest = Math.max(newest, statSync(f).mtimeMs);
    } catch {
      /* ignore */
    }
  }
  let head = null;
  try {
    head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    head = null;
  }
  return { file_count: files.length, newest_mtime_ms: Math.round(newest), git_head: head };
}

// ── build ────────────────────────────────────────────────────────────────────
function build() {
  const files = roots.flatMap((r) => walkTs(join(repo, r)));
  const records = files.flatMap((f) => parseFile(f, relative(repo, f)));
  const callables = records.filter((r) => r.kind === 'method' || r.kind === 'getter');

  // duplicate METHOD names across classes — the reuse-confusion signal
  const byName = new Map<string, IndexRecord[]>();
  for (const r of callables) {
    const k = r.name.toLowerCase();
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k)!.push(r);
  }
  const duplicates = [...byName.entries()]
    .filter(([, v]) => v.length > 1 && new Set(v.map((x: IndexRecord) => x.class)).size > 1)
    .map(([key, v]) => ({
      key,
      count: v.length,
      at: v.map((x: IndexRecord) => `${x.class}.${x.name} (${x.file}:${x.line})`),
    }))
    .sort((a, b) => b.count - a.count);

  const byAction = new Map<string | undefined, IndexRecord[]>();
  for (const r of callables) {
    if (!byAction.has(r.action_hash)) byAction.set(r.action_hash, []);
    byAction.get(r.action_hash)!.push(r);
  }
  const same_actions = [...byAction.entries()]
    .filter(([, v]) => v.length > 1 && (v[0]!.steps ?? 0) > 0)
    .map(([hash, v]) => ({
      action_hash: hash,
      names: v.map((x: IndexRecord) => `${x.class}.${x.name} (${x.file}:${x.line})`),
    }));

  const count = (kind: RecordKind): number => records.filter((r) => r.kind === kind).length;
  return {
    schema: 'script-gen/pageobject-index@1',
    generated_at: new Date().toISOString(),
    repo,
    roots,
    fingerprint: fingerprint(files),
    counts: {
      files: files.length,
      classes: count('class'),
      methods: count('method') + count('getter'),
      fields: count('field'),
      locator_fields: records.filter((r) => r.kind === 'field' && r.locator_like).length,
      locator_constants: count('locator'),
      functions: count('function'),
      fixtures: count('fixture'),
      duplicate_method_names: duplicates.length,
      semantic_duplicate_groups: same_actions.length,
    },
    duplicates,
    same_actions,
    records,
  };
}

function load(): PageObjectIndex | null {
  if (!existsSync(outPath)) return null;
  try {
    return JSON.parse(readFileSync(outPath, 'utf-8'));
  } catch {
    return null;
  }
}

// ── modes ────────────────────────────────────────────────────────────────────
if (has('--check')) {
  const idx = load();
  if (!idx) {
    console.log('STALE: no index at ' + outRel + ' — run the builder');
    process.exit(3);
  }
  const files = roots.flatMap((r) => walkTs(join(repo, r)));
  const now = fingerprint(files);
  const old = idx.fingerprint ?? {};
  const fresh =
    old.file_count === now.file_count &&
    old.git_head === now.git_head &&
    Math.abs((old.newest_mtime_ms ?? 0) - now.newest_mtime_ms) < 1000;
  if (fresh) {
    console.log(
      `FRESH: ${idx.counts.methods} methods in ${idx.counts.classes} classes across ${idx.counts.files} files (generated ${idx.generated_at})`
    );
    process.exit(0);
  }
  console.log(
    `STALE: index says ${old.file_count} files/head ${String(old.git_head).slice(0, 8)}; repo now ${now.file_count} files/head ${String(now.git_head).slice(0, 8)} — rebuild`
  );
  process.exit(3);
}

const exact = flag('--exists', null);
const sub = flag('--find', null);
const sameAs = flag('--same-actions', null);

if (exact || sub || sameAs || has('--dupes')) {
  const idx = load();
  if (!idx) {
    console.error('no index — build it first (omit query flags)');
    process.exit(3);
  }

  if (exact) {
    const q = exact.trim().toLowerCase();
    const hits = idx.records.filter((r) => r.key === q || r.name.toLowerCase() === q);
    console.log(JSON.stringify({ query: exact, exists: hits.length > 0, hits }, null, 1));
    process.exit(0);
  }
  if (sub) {
    const tokens = sub.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const scored = idx.records
      .filter((r) => r.kind !== 'class' || true)
      .map((r) => {
        const hay = `${r.key} ${r.kind === 'field' || r.kind === 'locator' ? (r.init ?? '') : ''}`.toLowerCase();
        return { r, score: tokens.filter((t) => hay.includes(t)).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.r.key.length - b.r.key.length)
      .slice(0, 25)
      .map((x) => ({
        kind: x.r.kind,
        name: x.r.class ? `${x.r.class}.${x.r.name}` : x.r.name,
        args: x.r.args,
        visibility: x.r.visibility,
        layer: x.r.layer,
        at: `${x.r.file}:${x.r.line}`,
        ...(x.r.init ? { init: x.r.init } : {}),
        matched: x.score,
      }));
    console.log(JSON.stringify({ query: sub, candidates: scored }, null, 1));
    process.exit(0);
  }
  if (sameAs) {
    const q = sameAs.trim().toLowerCase();
    const src = idx.records.find(
      (r) =>
        (r.kind === 'method' || r.kind === 'getter') && (r.key === q || r.name.toLowerCase() === q)
    );
    if (!src) {
      console.log(JSON.stringify({ query: sameAs, found: false }, null, 1));
      process.exit(0);
    }
    const twins = idx.records.filter(
      (r) =>
        (r.kind === 'method' || r.kind === 'getter') &&
        r.action_hash === src.action_hash &&
        r.key !== src.key
    );
    console.log(
      JSON.stringify(
        {
          query: sameAs,
          action_hash: src.action_hash,
          semantic_duplicates: twins.map((t) => ({
            name: `${t.class}.${t.name}`,
            at: `${t.file}:${t.line}`,
          })),
        },
        null,
        1
      )
    );
    process.exit(0);
  }
  console.log(
    JSON.stringify(
      {
        duplicate_method_names: idx.duplicates.slice(0, 50),
        total: idx.counts.duplicate_method_names,
      },
      null,
      1
    )
  );
  process.exit(0);
}

// default: build + write
const idx = build();
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(idx, null, 1) + '\n');
console.log(
  `wrote ${outRel}: ${idx.counts.classes} classes, ${idx.counts.methods} methods, ` +
    `${idx.counts.locator_fields} locator fields, ${idx.counts.locator_constants} locator constants, ${idx.counts.fixtures} fixtures, ` +
    `${idx.counts.duplicate_method_names} duplicated method names (${idx.counts.files} files)`
);
