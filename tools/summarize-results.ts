#!/usr/bin/env node
/**
 * summarize-results.ts — one per-test summary from a Playwright Test run.
 *
 * WHY: the script runner must judge every in-scope test the same way, and
 * reading a raw JSON report costs tokens and invites misreads. This parses it
 * in-process and prints a small JSON summary. It also reads verification-point
 * (VP) lines from each test's stdout: with an AiBuddy-style helper in debug
 * mode a failed VP is only printed — the test itself still PASSES — so a test
 * whose VPs failed is reported `failed` here.
 *
 * AI Lens Lite is Playwright-only: other runners' results are refused.
 *
 * USAGE
 *   node summarize-results.ts --playwright <report.json>   (--reporter=json)
 *   [--vp-regex '<regex with named groups name, expected, actual, status>']
 *   [--tc ID,ID]   keep only these test-case ids
 *
 * Output: {"totals":{…},"tests":[{name,tcid,file,status,runner_status,
 *          error,vp:{passed,failed:[{name,expected,actual}],not_found:[…]}}]}
 *   status = failed when the runner failed it OR any VP failed / was not found.
 */
import { readFileSync } from "node:fs";
import type {
  ResultSummary,
  TestStatus,
  TestSummary,
  VpSummary,
} from "./types.ts";

const argv = process.argv.slice(2);
const val = (n: string): string | null => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : null;
};
const die = (m: string): never => {
  console.error(`summarize-results: ${m}`);
  process.exit(2);
};

const ANSI = /\u001b\[[0-9;]*m/g;
const short = (s: unknown): string => {
  const t = String(s ?? "")
    .replace(ANSI, "")
    .trim();
  return t.length > 400 ? `${t.slice(0, 400)}…` : t;
};
const tcidFrom = (tags: string[], name: string): string | null => {
  for (const t of tags) {
    const m = /^@?TCID:([^:\s]+)/i.exec(t);
    if (m) return m[1];
  }
  const m =
    /(?<![A-Za-z0-9])([A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+)(?![a-z0-9])/.exec(name);
  return m ? m[1] : null;
};

// ---- VP lines ----------------------------------------------------------------
const VP_PATTERNS = [
  // AiBuddy-style helper: [AiBuddy][PASS] Field | expected='x' | actual='y'
  /\[AiBuddy\]\[(?<status>PASS|FAIL|CALC)\]\s*(?<name>.+?)\s*\|\s*expected='(?<expected>.*?)'\s*\|\s*actual='(?<actual>.*?)'\s*$/,
];
const custom = val("--vp-regex");
if (custom) VP_PATTERNS.unshift(new RegExp(custom));

function parseVps(text: string): VpSummary {
  const vp: VpSummary = { passed: 0, failed: [], not_found: [] };
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(ANSI, "").trim();
    if (!line) continue;
    const nf = /VP not found for field:\s*(.+)$/i.exec(line);
    if (nf) {
      const n = nf[1].trim();
      if (!vp.not_found.includes(n)) vp.not_found.push(n);
      continue;
    }
    for (const re of VP_PATTERNS) {
      const m = re.exec(line);
      if (!m?.groups) continue;
      const g = m.groups;
      const status = (
        g.status ?? (g.expected === g.actual ? "PASS" : "FAIL")
      ).toUpperCase();
      if (status === "CALC") break; // server-side calculated VP: not judged locally
      if (status === "PASS" || /^pass/i.test(status)) vp.passed++;
      else
        vp.failed.push({
          name: g.name,
          expected: g.expected,
          actual: g.actual,
        });
      break;
    }
  }
  return vp;
}

// ---- Playwright JSON report --------------------------------------------------
/** Only the fields this tool reads from a `--reporter=json` report. */
interface PwSuite {
  file?: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}
interface PwSpec {
  title: string;
  file?: string;
  tags?: string[];
  tests?: PwTest[];
}
interface PwTest {
  status?: string;
  annotations?: { description?: string }[];
  results?: PwResult[];
}
interface PwResult {
  status?: string;
  stdout?: { text?: string }[];
  error?: { message?: string };
  errors?: { message?: string }[];
}

/** A test before its VP text has been parsed and discarded. */
type PendingTest = Omit<TestSummary, "status" | "vp"> & { _vpText: string };

function playwright(json: { suites?: PwSuite[] }): PendingTest[] {
  const tests: PendingTest[] = [];
  const walk = (suite: PwSuite, file?: string): void => {
    for (const spec of suite.specs ?? [])
      for (const t of spec.tests ?? []) {
        const last: PwResult = (t.results ?? []).at(-1) ?? {};
        const tags = [
          ...(spec.tags ?? []),
          ...(t.annotations ?? []).map((a) => a.description ?? ""),
        ].map((x) => String(x));
        const out = (last.stdout ?? []).map((o) => o.text ?? "").join("");
        const s = last.status ?? t.status ?? "skipped";
        tests.push({
          name: spec.title,
          tcid: tcidFrom(tags, spec.title),
          file: spec.file ?? file ?? null,
          runner_status:
            s === "passed" ? "passed" : s === "skipped" ? "skipped" : "failed",
          error:
            s === "passed" || s === "skipped"
              ? null
              : short(last.error?.message ?? (last.errors ?? [])[0]?.message),
          _vpText: out,
        });
      }
    for (const child of suite.suites ?? []) walk(child, suite.file ?? file);
  };
  for (const s of json.suites ?? []) walk(s, s.file);
  return tests;
}

// ---- main --------------------------------------------------------------------
for (const other of ["--robot", "--junit"])
  if (argv.includes(other))
    die(
      `${other}: AI Lens Lite runs Playwright only — use the full AI Lens plugin for other frameworks`,
    );
if (!val("--playwright")) die("give --playwright <report.json>");
let tests: PendingTest[] = [];
try {
  tests = playwright(JSON.parse(readFileSync(String(val("--playwright")), "utf8")));
} catch (e) {
  die(`could not read results: ${(e as Error).message}`);
}
const keep = (val("--tc") ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
if (keep.length)
  tests = tests.filter(
    (t) =>
      keep.includes(String(t.tcid ?? "").toLowerCase()) ||
      keep.includes(t.name.toLowerCase()),
  );
const summaries: TestSummary[] = tests.map((t) => {
  const { _vpText, ...rest } = t;
  const vp = parseVps(_vpText);
  const status: TestStatus =
    t.runner_status === "skipped"
      ? "skipped"
      : t.runner_status === "failed" || vp.failed.length || vp.not_found.length
        ? "failed"
        : "passed";
  return { ...rest, vp, status };
});
const totals: Record<string, number> = {
  tests: summaries.length,
  passed: 0,
  failed: 0,
  skipped: 0,
  failed_only_by_vp: 0,
};
for (const t of summaries) {
  totals[t.status]!++;
  if (t.status === "failed" && t.runner_status === "passed")
    totals.failed_only_by_vp!++;
}
console.log(JSON.stringify({ totals, tests: summaries } satisfies ResultSummary, null, 1));
