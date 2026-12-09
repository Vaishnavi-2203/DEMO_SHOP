#!/usr/bin/env node
/**
 * design-verify.ts — check a /design-tests result, then build the sheet and
 * record the requirements. ONE process, after the designer finishes.
 *
 * WHY THIS EXISTS
 * ---------------
 * A designer that says "100% coverage" has not shown it. This tool reads what
 * it wrote and decides mechanically: every in-scope requirement has a test
 * case, every test case traces to a real requirement and has observable
 * expected results, every data set it names exists, and no credential value
 * reached any of it. Only a result that passes becomes a spreadsheet — the
 * same layout the explorer and script writer read, proven by reading it back
 * with parse-sheet.ts.
 *
 * USAGE
 *   node design-verify.ts --out <dir from design-preflight> [--push] [--no-kb]
 *
 * FAIL (exit 1, nothing written): missing or malformed files, duplicate IDs,
 * values outside the allowed sets, a test case with no steps or no expected
 * result, a reference to an unknown requirement or data set, an in-scope
 * requirement no test case covers, a credential value anywhere.
 * WARN (reported, written anyway): a high-priority rule/validation/API
 * requirement with no negative or boundary case, unused data sets, duplicate
 * titles, titles that repeat an existing test case.
 *
 * On a pass it writes <dest>/<set>-test-cases.xlsx (tabs: Test Cases, Test
 * Data, Requirements, Open Questions; never overwrites — a taken name gets
 * -2, -3), <out>/design-report.md, and — when the product has a KB and the
 * clone is clean — <kb>/.requirements/<set>.md + .requirements/index.md,
 * committed by explicit path (pushed with --push).
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  AUTOMATION,
  REQ_DIR,
  REQ_KINDS,
  REQ_PRIORITIES,
  SECRET_INLINE,
  SECRET_KEY,
  secretValueAllowed,
  TC_PRIORITIES,
  TC_TYPES,
  TECHNIQUES,
  readSet,
  renderIndex,
  renderSet,
  setPath,
} from "./design-kb.ts";
import type {
  DataSet,
  DesignedTc,
  Requirement,
  RequirementSet,
} from "./design-kb.ts";
import { writeWorkbook } from "./office.ts";
import {
  git,
  gitDirty,
  gitPushUpstream,
  parseArgv,
  runTool,
  today,
  uploadsIn,
} from "./support.ts";

interface Finding {
  level: "FAIL" | "WARN";
  rule: string;
  detail: string;
}

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), ["--out"]));
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const outDir = typeof opts.out === "string" ? resolve(opts.out) : null;
if (!outDir || !existsSync(join(outDir, "preflight.json"))) {
  console.error(
    "usage: node design-verify.ts --out <dir from design-preflight> [--push] [--no-kb]",
  );
  process.exit(2);
}
const pf = JSON.parse(readFileSync(join(outDir, "preflight.json"), "utf8")) as {
  name: string;
  prefix: string;
  kb_path: string | null;
  sources: { file: string; sha256: string }[];
  files: Record<string, string | null>;
};

const findings: Finding[] = [];
const add = (level: Finding["level"], rule: string, detail: string) =>
  findings.push({ level, rule, detail });

function jsonl<T>(path: string, label: string): T[] {
  if (!existsSync(path)) {
    add("FAIL", "missing-file", `${label} was not written: ${path}`);
    return [];
  }
  const rows: T[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.trim()) return;
      try {
        rows.push(JSON.parse(line) as T);
      } catch {
        add("FAIL", "bad-json", `${label} line ${i + 1} is not valid JSON`);
      }
    });
  return rows;
}

// ── read ────────────────────────────────────────────────────────────────────
let reqs: Requirement[] = [];
const reqFile = pf.files.requirements!;
if (!existsSync(reqFile))
  add("FAIL", "missing-file", `requirements were not written: ${reqFile}`);
else {
  try {
    reqs =
      (
        JSON.parse(readFileSync(reqFile, "utf8")) as {
          requirements: Requirement[];
        }
      ).requirements ?? [];
  } catch {
    add("FAIL", "bad-json", "requirements.json is not valid JSON");
  }
}
const tcs = jsonl<DesignedTc>(pf.files.test_cases!, "test-cases.jsonl");
const tds = jsonl<DataSet>(pf.files.test_data!, "test-data.jsonl");
const questions = existsSync(pf.files.questions!)
  ? readFileSync(pf.files.questions!, "utf8")
      .split("\n")
      .filter((l) => /^\s*[-*]\s+\S/.test(l))
      .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
  : [];

// ── shape ───────────────────────────────────────────────────────────────────
const oneOf = (v: unknown, allowed: readonly string[]) =>
  typeof v === "string" && allowed.includes(v);
const dupes = (ids: string[]) => [
  ...new Set(ids.filter((id, i) => ids.indexOf(id) !== i)),
];
if (!reqs.length && existsSync(reqFile))
  add("FAIL", "no-requirements", "requirements.json holds no requirements");
if (!tcs.length && existsSync(pf.files.test_cases!))
  add("FAIL", "no-test-cases", "test-cases.jsonl holds no test cases");
for (const d of dupes(reqs.map((r) => r.id)))
  add("FAIL", "duplicate-id", `requirement ${d} appears more than once`);
for (const d of dupes(tcs.map((t) => t.id)))
  add("FAIL", "duplicate-id", `test case ${d} appears more than once`);
for (const d of dupes(tds.map((t) => t.id)))
  add("FAIL", "duplicate-id", `data set ${d} appears more than once`);

const reqIds = new Set(reqs.map((r) => r.id));
const tdIds = new Set(tds.map((t) => t.id));
const idRe = new RegExp(`^${pf.prefix}-\\d{3,}$`);
for (const r of reqs) {
  if (!r.id || !r.text?.trim())
    add(
      "FAIL",
      "requirement-shape",
      `a requirement has no id or no text (${r.id ?? "?"})`,
    );
  if (!oneOf(r.kind, REQ_KINDS))
    add(
      "FAIL",
      "requirement-shape",
      `${r.id}: kind "${r.kind}" is not one of ${REQ_KINDS.join("/")}`,
    );
  if (!oneOf(r.priority, REQ_PRIORITIES))
    add(
      "FAIL",
      "requirement-shape",
      `${r.id}: priority "${r.priority}" is not one of ${REQ_PRIORITIES.join("/")}`,
    );
  if (typeof r.in_scope !== "boolean")
    add("FAIL", "requirement-shape", `${r.id}: in_scope must be true or false`);
  if (!r.source?.trim())
    add(
      "FAIL",
      "requirement-shape",
      `${r.id}: no source — every requirement cites its document and section`,
    );
}
for (const t of tcs) {
  const at = t.id ?? "?";
  if (!idRe.test(at))
    add(
      "FAIL",
      "tc-shape",
      `test case id "${at}" does not match ${pf.prefix}-001`,
    );
  if (!t.title?.trim()) add("FAIL", "tc-shape", `${at}: no title`);
  if (!oneOf(t.priority, TC_PRIORITIES))
    add(
      "FAIL",
      "tc-shape",
      `${at}: priority "${t.priority}" is not one of ${TC_PRIORITIES.join("/")}`,
    );
  if (!oneOf(t.type, TC_TYPES))
    add(
      "FAIL",
      "tc-shape",
      `${at}: type "${t.type}" is not one of ${TC_TYPES.join("/")}`,
    );
  if (!oneOf(t.technique, TECHNIQUES))
    add(
      "FAIL",
      "tc-shape",
      `${at}: technique "${t.technique}" is not one of ${TECHNIQUES.join("/")}`,
    );
  if (!oneOf(t.automation, AUTOMATION))
    add(
      "FAIL",
      "tc-shape",
      `${at}: automation "${t.automation}" is not one of ${AUTOMATION.join("/")}`,
    );
  if (
    !Array.isArray(t.steps) ||
    !t.steps.length ||
    t.steps.some((s) => !s?.action?.trim())
  )
    add(
      "FAIL",
      "tc-steps",
      `${at}: needs at least one step, and every step an action`,
    );
  else if (!t.steps.some((s) => s.expected?.trim()))
    add("FAIL", "tc-expected", `${at}: no step states an expected result`);
  if (!Array.isArray(t.requirements) || !t.requirements.length)
    add("FAIL", "tc-trace", `${at}: traces to no requirement`);
  for (const r of t.requirements ?? [])
    if (!reqIds.has(r))
      add("FAIL", "tc-trace", `${at}: traces to unknown requirement ${r}`);
  if (t.data_set && !tdIds.has(t.data_set))
    add(
      "FAIL",
      "tc-data",
      `${at}: data set ${t.data_set} is not in test-data.jsonl`,
    );
}
for (const d of tds) {
  if (!d.id || typeof d.values !== "object" || d.values === null)
    add(
      "FAIL",
      "td-shape",
      `data set ${d.id ?? "?"} has no id or no values object`,
    );
  for (const [k, v] of Object.entries(d.values ?? {}))
    if (SECRET_KEY.test(k) && String(v ?? "").trim() && !secretValueAllowed(String(v), d.purpose ?? ""))
      add(
        "FAIL",
        "credential-value",
        `${d.id}: field "${k}" holds a value — credentials are role NAMES only; put the role in "role"`,
      );
}

// ── coverage ────────────────────────────────────────────────────────────────
const coveredBy = new Map<string, string[]>();
for (const t of tcs)
  for (const r of t.requirements ?? [])
    coveredBy.set(r, [...(coveredBy.get(r) ?? []), t.id]);
for (const r of reqs.filter((x) => x.in_scope)) {
  const by = coveredBy.get(r.id) ?? [];
  if (!by.length)
    add(
      "FAIL",
      "uncovered",
      `${r.id} (${r.priority}) has no test case: ${r.text.slice(0, 90)}`,
    );
  else if (
    r.priority === "high" &&
    ["business-rule", "validation", "api"].includes(r.kind) &&
    !tcs.some(
      (t) =>
        by.includes(t.id) && ["negative", "boundary", "edge"].includes(t.type),
    )
  ) {
    add(
      "WARN",
      "no-negative",
      `${r.id} is a high-priority ${r.kind} requirement with only positive cases`,
    );
  }
}
for (const d of tds)
  if (!tcs.some((t) => t.data_set === d.id))
    add("WARN", "unused-data", `data set ${d.id} is used by no test case`);
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const titles = tcs.map((t) => norm(t.title ?? ""));
for (const d of dupes(titles))
  add("WARN", "duplicate-title", `more than one test case is titled "${d}"`);
if (pf.files.existing && existsSync(pf.files.existing)) {
  const old = new Map(
    (
      JSON.parse(readFileSync(pf.files.existing, "utf8")) as {
        id: string;
        title: string;
      }[]
    ).map((e) => [norm(e.title), e.id]),
  );
  for (const t of tcs)
    if (old.has(norm(t.title ?? "")))
      add(
        "WARN",
        "repeats-existing",
        `${t.id} repeats existing test case ${old.get(norm(t.title))}`,
      );
}

// ── secrets in free text ────────────────────────────────────────────────────
const texts: [string, string][] = [
  ...reqs.map((r): [string, string] => [r.id, `${r.text} ${r.note ?? ""}`]),
  ...tcs.map((t): [string, string] => [
    t.id,
    [
      t.title,
      t.preconditions,
      ...(t.steps ?? []).flatMap((s) => [s.action, s.expected ?? ""]),
    ].join(" "),
  ]),
  ...tds.map((d): [string, string] => [d.id, d.purpose ?? ""]),
  ...questions.map((q, i): [string, string] => [`question ${i + 1}`, q]),
];
for (const [where, text] of texts)
  if (SECRET_INLINE.test(text ?? ""))
    add(
      "FAIL",
      "credential-value",
      `${where}: text carries what looks like a credential value — name the role or the variable instead`,
    );

const fails = findings.filter((f) => f.level === "FAIL");
const summary: Record<string, unknown> = {
  ok: fails.length === 0,
  name: pf.name,
  requirements: {
    total: reqs.length,
    in_scope: reqs.filter((r) => r.in_scope).length,
    covered: reqs.filter((r) => r.in_scope && coveredBy.has(r.id)).length,
  },
  test_cases: {
    total: tcs.length,
    by_type: count(tcs.map((t) => t.type)),
    by_priority: count(tcs.map((t) => t.priority)),
  },
  data_sets: tds.length,
  questions: questions.length,
  findings,
};
if (fails.length) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(1);
}

// ── the sheet ───────────────────────────────────────────────────────────────
const dest = pf.files.dest!;
mkdirSync(dest, { recursive: true });
let sheetPath = join(dest, `${pf.name}-test-cases.xlsx`);
for (let n = 2; existsSync(sheetPath); n++)
  sheetPath = join(dest, `${pf.name}-test-cases-${n}.xlsx`);
// A single step stays unnumbered: parse-sheet keeps a lone "1." as part of the text.
const numbered = (xs: string[]) =>
  xs.length === 1 ? xs[0]! : xs.map((x, i) => `${i + 1}. ${x}`).join("\n");
// The sign-in form's own fields (a "Username" / "Password" the steps type)
// fold into Login User / Login Password — one pair of columns, the same
// convention a hand-written sheet uses: the exact value typed, a deliberate
// wrong value, or blank. A reference to the role's own valid credential
// ("{valid password for maker}") is written blank: the role column already
// says whose account it is, and a blank cell lets the product's credentials
// entry sign in. A deliberate empty is blank too; its Purpose says so.
const LOGIN_USER_FIELD = /^(user ?name|user ?id|login|login ?(id|name))$/i;
const LOGIN_PASS_FIELD = /^(password|passwd|pwd)$/i;
const loginCell = (d: DataSet, re: RegExp): string => {
  const k = Object.keys(d.values ?? {}).find((x) => re.test(x.trim()));
  const v = k ? String(d.values![k] ?? "").trim() : "";
  return /^\{[^{}]+\}$/.test(v) ? "" : v;
};
const fields = [...new Set(tds.flatMap((d) => Object.keys(d.values ?? {})))].filter(
  (f) => !LOGIN_USER_FIELD.test(f.trim()) && !LOGIN_PASS_FIELD.test(f.trim()),
);
const tdById = new Map(tds.map((d) => [d.id, d]));
const tabs = [
  {
    name: "Test Cases",
    rows: [
      [
        "Test Case Id",
        "Feature",
        "Scenario",
        "Priority",
        "Type",
        "Technique",
        "Requirement Ref",
        "Prerequisites",
        "Action Steps",
        "Expected Outcome",
        "Data Set",
        "Automation",
      ],
      ...tcs.map((t) => [
        t.id,
        t.feature ?? "",
        t.title,
        t.priority,
        t.type,
        t.technique,
        t.requirements.join(", "),
        t.preconditions ?? "",
        numbered(t.steps.map((s) => s.action)),
        t.steps.length === 1
          ? (t.steps[0]!.expected ?? "").trim()
          : t.steps
              .map((s, i) =>
                s.expected?.trim() ? `${i + 1}. ${s.expected.trim()}` : "",
              )
              .filter(Boolean)
              .join("\n"),
        t.data_set ?? "",
        t.automation,
      ]),
    ],
  },
  {
    name: "Test Data",
    rows: [
      [
        "Test Case Id",
        "Data Set",
        "App URL",
        "Login Role",
        "Login User",
        "Login Password",
        ...fields,
        "Purpose",
      ],
      ...tcs
        .filter((t) => t.data_set)
        .map((t) => {
          const d = tdById.get(t.data_set!)!;
          return [
            t.id,
            d.id,
            "",
            d.role ?? "",
            loginCell(d, LOGIN_USER_FIELD),
            loginCell(d, LOGIN_PASS_FIELD),
            ...fields.map((f) => String(d.values?.[f] ?? "")),
            d.purpose ?? "",
          ];
        }),
    ],
  },
  {
    name: "Requirements",
    rows: [
      [
        "Requirement Id",
        "Kind",
        "Priority",
        "In Scope",
        "Requirement",
        "Source",
        "Covered By",
      ],
      ...reqs.map((r) => [
        r.id,
        r.kind,
        r.priority,
        r.in_scope ? "yes" : "no",
        r.text,
        r.source,
        (coveredBy.get(r.id) ?? []).join(", "),
      ]),
    ],
  },
  {
    name: "Open Questions",
    rows: [["#", "Question"], ...questions.map((q, i) => [String(i + 1), q])],
  },
];
// Files the upload steps need: someone commits the "provide" ones to the
// automation repo's files folder; the test generates the rest.
const fileUse = new Map<string, { kind: string; tcs: Set<string>; purpose: string }>();
for (const t of tcs) {
  const d = t.data_set ? tdById.get(t.data_set) : undefined;
  for (const u of uploadsIn(d?.values ?? {}, null)) {
    const e = fileUse.get(u.name) ?? { kind: u.generated ? "generated in the test" : "provide — commit to the files folder", tcs: new Set<string>(), purpose: d?.purpose ?? "" };
    e.tcs.add(t.id);
    fileUse.set(u.name, e);
  }
}
if (fileUse.size)
  tabs.push({
    name: "Files to Provide",
    rows: [["File", "Kind", "Used By", "Purpose"], ...[...fileUse].map(([name, e]) => [name, e.kind, [...e.tcs].join(", "), e.purpose])],
  });
summary.files = [...fileUse].map(([name, e]) => ({ name, kind: e.kind, tcs: [...e.tcs] }));
writeFileSync(sheetPath, writeWorkbook(tabs));

// read it back the way /explore and /script-gen will
const cols = runTool("parse-sheet", [sheetPath, "Test Cases", "--columns"]);
const colInfo =
  cols.status === 0
    ? (JSON.parse(cols.stdout) as {
        confidence: string;
        columns: Record<string, string>;
      })
    : null;
const normed = runTool("parse-sheet", [
  sheetPath,
  "Test Cases",
  "--normalize",
  "--compact",
]);
const readBack =
  normed.status === 0
    ? (JSON.parse(normed.stdout) as { tcs: unknown[] }).tcs.length
    : -1;
const readable =
  colInfo?.confidence === "high" &&
  colInfo.columns.id === "Test Case Id" &&
  !!colInfo.columns.steps &&
  !!colInfo.columns.expected &&
  readBack === tcs.length;
if (!readable)
  add(
    "WARN",
    "read-back",
    `parse-sheet read the sheet with ${colInfo?.confidence ?? "no"} confidence and ${readBack} test case(s) — check the Test Cases tab before running /explore`,
  );
summary.sheet = sheetPath;
summary.read_back = {
  confidence: colInfo?.confidence ?? null,
  test_cases: readBack,
};

// ── requirements → KB ───────────────────────────────────────────────────────
const kb = pf.kb_path;
let kbResult = "no KB configured — requirements kept in the sheet only";
if (kb && !opts["no-kb"]) {
  const dirty = gitDirty(kb).filter((p) => !p.includes(`${REQ_DIR}/`));
  if (dirty.length)
    kbResult = `not written: the KB clone has other uncommitted changes (${dirty.slice(0, 3).join(", ")}) — another run may be live`;
  else {
    const set: RequirementSet = {
      name: pf.name,
      sources: pf.sources,
      requirements: reqs,
    };
    mkdirSync(join(kb, REQ_DIR), { recursive: true });
    writeFileSync(
      setPath(kb, pf.name),
      renderSet(set, coveredBy, questions, today(), basename(sheetPath)),
    );
    const sets = readdirSync(join(kb, REQ_DIR))
      .filter((f) => f.endsWith(".md") && f !== "index.md")
      .map((f) => f.replace(/\.md$/, ""))
      .map((n) => ({
        name: n,
        requirements: readSet(kb, n)?.requirements.length ?? 0,
        date:
          n === pf.name
            ? today()
            : (readFileSync(setPath(kb, n), "utf8").match(
                /^timestamp: (.+)$/m,
              )?.[1] ?? ""),
      }));
    writeFileSync(join(kb, REQ_DIR, "index.md"), renderIndex(sets));
    const paths = [`${REQ_DIR}/${pf.name}.md`, `${REQ_DIR}/index.md`];
    git(kb, ["add", "--", ...paths]);
    const staged = git(kb, ["diff", "--cached", "--name-only"]).stdout.trim();
    if (!staged)
      kbResult = "unchanged — the KB already holds this requirement set";
    else {
      const c = git(kb, [
        "commit",
        "-m",
        `requirements: ${pf.name} (${reqs.length} requirements from ${pf.sources.length} document(s))`,
        "--",
        ...paths,
      ]);
      if (c.status !== 0)
        kbResult = /Author identity unknown|user\.email/.test(c.stderr)
          ? "commit failed: git has no user.name / user.email on this machine — set them (git config --global user.name …; user.email …) and run design-verify again"
          : `commit failed: ${c.stderr.trim().split("\n")[0]}`;
      else {
        const sha = git(kb, ["rev-parse", "--short", "HEAD"]).stdout.trim();
        kbResult = `committed ${sha}`;
        if (opts.push) {
          git(kb, ["pull", "--rebase", "--autostash"], 90_000);
          const p = gitPushUpstream(kb);
          kbResult +=
            p.status === 0
              ? ` and pushed to ${p.target}`
              : ` — push failed: ${p.stderr.trim().split("\n")[0]}`;
        }
      }
    }
  }
}
summary.kb = kbResult;

// ── report ──────────────────────────────────────────────────────────────────
const r = summary.requirements as {
  total: number;
  in_scope: number;
  covered: number;
};
const warns = findings.filter((f) => f.level === "WARN");
writeFileSync(
  join(outDir, "design-report.md"),
  [
    `# Test design — ${pf.name}`,
    "",
    `Sources: ${pf.sources.map((s) => s.file).join(", ")}`,
    `Sheet: ${sheetPath}`,
    "",
    `| Requirements | In scope | Covered | Test cases | Data sets | Open questions |`,
    `| --- | --- | --- | --- | --- | --- |`,
    `| ${r.total} | ${r.in_scope} | ${r.covered} | ${tcs.length} | ${tds.length} | ${questions.length} |`,
    "",
    `By type: ${Object.entries(count(tcs.map((t) => t.type)))
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ")}`,
    `By priority: ${Object.entries(count(tcs.map((t) => t.priority)))
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ")}`,
    `KB: ${kbResult}`,
    ...(warns.length
      ? ["", "## Warnings", "", ...warns.map((w) => `- ${w.rule}: ${w.detail}`)]
      : []),
    ...(fileUse.size
      ? [
          "",
          "## Files the upload steps need",
          "",
          "Commit the \"provide\" files to the automation repo's files folder (default `test-data/files`) before `/explore` or `/script-run`; the tests generate the rest.",
          "",
          ...[...fileUse].map(([name, e]) => `- \`${name}\` — ${e.kind} (${[...e.tcs].join(", ")})`),
        ]
      : []),
    ...(questions.length
      ? [
          "",
          "## Open questions for the document owners",
          "",
          ...questions.map((q) => `- ${q}`),
        ]
      : []),
    "",
  ].join("\n"),
);
summary.report = join(outDir, "design-report.md");
summary.findings = findings;
console.log(JSON.stringify(summary, null, 2));

function count(xs: string[]): Record<string, number> {
  const o: Record<string, number> = {};
  for (const x of xs) o[x] = (o[x] ?? 0) + 1;
  return o;
}
