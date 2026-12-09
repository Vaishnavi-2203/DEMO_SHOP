#!/usr/bin/env node
/**
 * secret-scan.ts — check run artifacts for credential VALUES without ever
 * printing one.
 *
 * WHY THIS EXISTS
 * ---------------
 * Across the 2026-08 batches on one product, walkers leaked a username into a
 * KB entry (twice), into report rows (twice), and one wrote a full parsed TD
 * row into a scratch file. Every one was caught by a deterministic scan of the
 * artifacts against the sheet's credential cells BEFORE anything was pushed or
 * handed to the TC owners. This is that scan, as a tool: the verify step of the
 * runbooks runs it on the report files, the KB diff, and the scratch dir.
 *
 * Values are compared in-process; output names only the COLUMN or ENV KEY whose
 * value was found, never the value itself. Exit 0 clean, 1 leak, 2 usage error.
 *
 * USAGE
 *   node secret-scan.ts (--sheet <TestData.xlsx|.csv> [--tab <name>] [--cols User_ID,Password,...]
 *                         [--header-row N] [--map <json|file>]
 *                         | --env <file> [--env-keys K1,K2,...]) [both may be given]
 *                        [--files <f1> <f2> ...]          # report files, briefs, anything
 *                        [--dir <path>]                   # sweep a tree (skips .xlsx/.xls/binaries)
 *                        [--git <repo> <rev-or-range>]    # `git show <rev>` / `git log -p <range>`
 *                        [--parser <path to parse-sheet.ts>]
 *
 *   Default --cols: every credential column the parser detects (user, password
 *   and same-prefix company/tenant fields of each set)
 *   and every header matching /user|pass|pwd|secret|token/i.
 *   Default --env-keys: every key in the env file.
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const val = <D extends string | null>(name: string, dflt: D = null as D): string | D => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")
    ? argv[i + 1]
    : dflt;
};
const listAfter = (name: string): string[] => {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith("--"); j++)
    out.push(argv[j]);
  return out;
};
const die: (msg: string) => never = (msg) => {
  console.error(`secret-scan: ${msg}`);
  process.exit(2);
};

const sheet = val("--sheet");
const envFile = val("--env");
if (!sheet && !envFile) die("need --sheet <xlsx> and/or --env <file>");

const here = dirname(fileURLToPath(import.meta.url));
const parserPath =
  val("--parser") ||
  [
    join(here, "parse-sheet.ts"),
  ].find((p) => existsSync(p));

// secrets: Map<value, label>  (label = column name or env key NAME)
const secrets = new Map<string, string>();
const addSecret = (v: unknown, label: string): void => {
  const s = String(v ?? "").trim();
  if (s.length >= 3 && !secrets.has(s)) secrets.set(s, label);
};

if (sheet) {
  if (!parserPath) die("bundled parser not found — pass --parser");
  const args = [parserPath, sheet];
  const tab = val("--tab");
  if (tab) args.push(tab);
  const headerRow = val("--header-row");
  if (headerRow) args.push("--header-row", headerRow);
  const mapSpec = val("--map");
  if (mapSpec) args.push("--map", mapSpec);
  let parsed: {
    headers?: string[];
    rows?: Record<string, string>[];
    credential_sets?: { user?: string; password?: string; extra?: string[] }[];
  };
  try {
    parsed = JSON.parse(
      execFileSync(process.execPath, args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch (e) {
    die(`could not parse the workbook: ${(e as Error).message.split("\n")[0]}`);
  }
  const headers = parsed.headers || [];
  const colSpec = val("--cols");
  const cols = colSpec
    ? colSpec.split(",").map((s) => s.trim())
    : [
        ...new Set([
          ...(parsed.credential_sets || []).flatMap((c) =>
            [c.user, c.password, ...(c.extra || [])].filter(
              (x): x is string => Boolean(x),
            ),
          ),
          ...headers.filter((h: string) =>
            /user|pass|pwd|secret|token/i.test(String(h)),
          ),
        ]),
      ];
  for (const row of parsed.rows || [])
    for (const c of cols) addSecret(row[c], `sheet column "${c}"`);
}
if (envFile) {
  if (!existsSync(envFile)) die(`env file not found: ${envFile}`);
  const envKeySpec = val("--env-keys");
  const wanted = envKeySpec
    ? new Set(envKeySpec.split(",").map((s) => s.trim()))
    : null;
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(
      /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/,
    );
    if (!m) continue;
    if (wanted && !wanted.has(m[1])) continue;
    let v = m[2];
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    )
      v = v.slice(1, -1);
    addSecret(v, `env key ${m[1]}`);
  }
}
if (!secrets.size)
  die("no credential values collected — check --cols / --env-keys");

// ---- targets -------------------------------------------------------------
const BINARY_EXT = new Set([
  ".xlsx",
  ".xls",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".pdf",
  ".zip",
  ".gz",
  ".node",
]);
const targets = []; // {label, text}
for (const f of listAfter("--files")) {
  if (!existsSync(f)) {
    console.error(`secret-scan: missing file ${f}`);
    continue;
  }
  targets.push({ label: f, text: readFileSync(f, "utf8") });
}
const dir = val("--dir");
const sources = new Set(
  [sheet, envFile].filter((f): f is string => Boolean(f)).map((f) => resolve(f)),
);
const skipped: string[] = [];
if (dir) {
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      let st: import('node:fs').Stats;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (e !== "node_modules" && e !== ".git") walk(p);
        continue;
      }
      if (
        BINARY_EXT.has(extname(e).toLowerCase()) ||
        st.size > 20 * 1024 * 1024 ||
        sources.has(resolve(p))
      )
        continue;
      try {
        const text = readFileSync(p, "utf8");
        // credential carriers by design (the generated login-fill script
        // declares itself) are inputs, not leaks
        if (text.slice(0, 400).includes("HOLDS CREDENTIAL VALUES")) {
          skipped.push(p);
          continue;
        }
        targets.push({ label: p, text });
      } catch {
        /* skip unreadable */
      }
    }
  };
  walk(dir);
}
/**
 * What the commits ADD: their messages and the "+" lines of each hunk. A
 * diff's context and removed lines are already in the base — a value there
 * is not this run's leak, and flagging it stops a clean run from pushing.
 */
function addedOnly(patch: string): string {
  let inHunk = false;
  const out: string[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("commit ") || line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (inHunk) {
      if (line.startsWith("+")) out.push(line.slice(1));
    } else if (!line.startsWith("--- ") && !line.startsWith("+++ ")) out.push(line);
  }
  return out.join("\n");
}

const git = listAfter("--git");
if (git.length) {
  const [repo, rev] = git;
  if (!repo || !rev) die("--git <repo> <rev-or-range>");
  const cmd = rev.includes("..") ? ["log", "-p", rev] : ["show", rev];
  const text = execFileSync("git", ["-C", repo, ...cmd], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  targets.push({ label: `git ${cmd.join(" ")} @ ${repo}`, text: addedOnly(text) });
}
if (!targets.length) die("nothing to scan — give --files, --dir, and/or --git");

// ---- scan ----------------------------------------------------------------
let leaks = 0;
for (const t of targets) {
  const hit = [];
  for (const [value, label] of secrets)
    if (t.text.includes(value)) hit.push(label);
  if (hit.length) {
    leaks++;
    console.log(`LEAK  ${t.label} — value of ${[...new Set(hit)].join(", ")}`);
  } else console.log(`clean ${t.label}`);
}
for (const p of skipped) console.log(`skip  ${p} — declares it holds credential values (login-fill script); delete it when the batch ends`);
console.log(
  leaks
    ? `\n${leaks} target(s) contain credential values — scrub BEFORE pushing or handing off.`
    : "\nall targets clean",
);
process.exit(leaks ? 1 : 0);
