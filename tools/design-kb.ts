/**
 * design-kb.ts — the requirements knowledge /design-tests keeps in the product
 * KB, and the shapes its designer writes. Not a CLI.
 *
 * WHERE IT LIVES, AND WHY THERE
 * -----------------------------
 * `<kb>/.requirements/` in the same KB repo the explorer and script writer use:
 * one entry per document set, plus `.requirements/index.md`. A dot-folder on
 * purpose: every kb-brief and kb-lint — this repo's, and every Claude plugin's
 * copy — skips entries whose name starts with ".", so an exploration or generation run
 * reads and lints exactly what it did before this command existed — the
 * designer can read their screens and rules, they never see its requirements.
 *
 * Each entry is readable markdown (a table a BA can review in the Git host)
 * with the machine copy in an HTML comment, so a later run over unchanged
 * documents reuses the same requirement IDs instead of re-deriving them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const REQ_DIR = ".requirements";

export const REQ_KINDS = [
  "functional",
  "business-rule",
  "validation",
  "ui",
  "api",
  "integration",
  "security",
  "performance",
  "other",
] as const;
export const REQ_PRIORITIES = ["high", "medium", "low"] as const;
export const TC_PRIORITIES = ["P1", "P2", "P3"] as const;
export const TC_TYPES = [
  "positive",
  "negative",
  "boundary",
  "edge",
  "e2e",
  "api",
  "non-functional",
] as const;
export const TECHNIQUES = [
  "equivalence-partitioning",
  "boundary-value",
  "decision-table",
  "state-transition",
  "use-case",
  "error-guessing",
  "api-contract",
] as const;
export const AUTOMATION = ["ui", "api", "manual"] as const;

export interface Requirement {
  id: string;
  kind: (typeof REQ_KINDS)[number];
  priority: (typeof REQ_PRIORITIES)[number];
  in_scope: boolean;
  text: string;
  source: string;
  note?: string;
}

export interface DesignedStep {
  action: string;
  expected?: string;
}

export interface DesignedTc {
  id: string;
  feature: string;
  title: string;
  priority: (typeof TC_PRIORITIES)[number];
  type: (typeof TC_TYPES)[number];
  technique: (typeof TECHNIQUES)[number];
  requirements: string[];
  preconditions: string;
  steps: DesignedStep[];
  data_set: string | null;
  automation: (typeof AUTOMATION)[number];
}

export interface DataSet {
  id: string;
  role: string;
  values: Record<string, string>;
  purpose: string;
}

export interface RequirementSet {
  name: string;
  sources: { file: string; sha256: string }[];
  requirements: Requirement[];
}

export const setPath = (kb: string, name: string): string =>
  join(kb, REQ_DIR, `${name}.md`);

export function readSet(kb: string, name: string): RequirementSet | null {
  const p = setPath(kb, name);
  if (!existsSync(p)) return null;
  const m = readFileSync(p, "utf8").match(
    /<!-- requirements-json\n([\s\S]*?)\n-->/,
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as RequirementSet;
  } catch {
    return null;
  }
}

const cell = (s: string): string =>
  s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

export function renderSet(
  set: RequirementSet,
  coveredBy: Map<string, string[]>,
  questions: string[],
  date: string,
  sheetName: string,
): string {
  const inScope = set.requirements.filter((r) => r.in_scope).length;
  return [
    "---",
    "type: requirements",
    `title: Requirements — ${set.name}`,
    `description: ${set.requirements.length} requirements (${inScope} in scope) from ${set.sources.length} document(s), extracted for test design.`,
    "sources:",
    ...set.sources.map((s) => `  - file: ${s.file}\n    sha256: ${s.sha256}`),
    `timestamp: ${date}`,
    `test_case_sheet: ${sheetName}`,
    "---",
    "",
    `# Requirements — ${set.name}`,
    "",
    `Extracted by \`/design-tests\` on ${date} from ${set.sources.map((s) => s.file).join(", ")}. The test cases are in \`${sheetName}\`.`,
    "`/explore` and `/script-gen` do not read this folder.",
    "",
    "| ID | Kind | Priority | In scope | Requirement | Source | Covered by |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...set.requirements.map(
      (r) =>
        `| ${r.id} | ${r.kind} | ${r.priority} | ${r.in_scope ? "yes" : "no"} | ${cell(r.text)} | ${cell(r.source)} | ${(coveredBy.get(r.id) ?? []).join(", ")} |`,
    ),
    ...(questions.length
      ? ["", "## Open questions", "", ...questions.map((q) => `- ${q}`)]
      : []),
    "",
    "<!-- requirements-json",
    JSON.stringify(set),
    "-->",
    "",
  ].join("\n");
}

export function renderIndex(
  sets: { name: string; requirements: number; date: string }[],
): string {
  return [
    "---",
    "type: index",
    "title: Requirements",
    "description: Requirement sets extracted from BRDs, PRDs and API specs by /design-tests.",
    "---",
    "",
    "# Requirements",
    "",
    "One entry per document set. Written by `/design-tests`; `/explore` and `/script-gen` skip this folder.",
    "",
    "| Set | Requirements | Updated |",
    "| --- | --- | --- |",
    ...sets
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (s) => `| [${s.name}](${s.name}.md) | ${s.requirements} | ${s.date} |`,
      ),
    "",
  ].join("\n");
}

/** Keys and inline patterns that mean a credential value is present. */
export const SECRET_KEY =
  /pass(word|wd|code)?$|^pwd$|secret|token|api[_ -]?key|private[_ -]?key|^otp$|^pin$|^mfa/i;
export const SECRET_INLINE =
  /\b(password|passwd|pwd|secret|api[_ -]?key|token)\s*[:=]\s*["']?[^\s"',;]{3,}/i;

/**
 * A credential-named test-data field may hold a REFERENCE ("{valid OTP for
 * maker}") or a value its data set says is deliberately wrong (a negative
 * login case); anything else is a credential value.
 */
export function secretValueAllowed(value: string, purpose: string): boolean {
  return /^\{[^{}]+\}$/.test(value.trim()) || /\b(invalid|wrong|incorrect|expired|bad|mismatch|negative|not valid)\b/i.test(purpose);
}
