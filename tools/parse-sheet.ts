#!/usr/bin/env node
// parse-sheet.ts — format-agnostic test-case sheet parser. Zero dependencies
// (node:fs + node:zlib only).
//
// Reads .xlsx, .csv / .tsv / .txt (delimiter sniffed: , ; TAB |; UTF-8 BOM
// and UTF-16 handled) and JSON (an array of objects, or an object holding
// one). No column name is assumed: the header row is detected, and each
// column is assigned a ROLE (id, title, steps, expected, ...) from a broad
// alias table — AiBuddy, TestRail, Zephyr, Xray, qTest, Azure DevOps and
// plain hand-made sheets all resolve. A team-confirmed mapping (--map)
// always wins over detection.
//
// usage:
//   node parse-sheet.ts <file> [tab] [--header-row N] [--map JSON|file]
//        [--tc ID,ID] [--strip-credentials]          raw rows + detected roles
//   node parse-sheet.ts <file> [tab] --normalize ...  canonical TC model
//   node parse-sheet.ts <file> [tab] --normalize --compact   the hand-off form:
//        same TCs, one per line, minified, empty fields and source_rows dropped
//   node parse-sheet.ts <file> [tab] --columns ...    detection report only
//   node parse-sheet.ts <file> --list-tabs
//
// Raw mode keeps the historical shape ({headers, rows}) and adds header_row,
// roles, credential_sets and url_columns. --normalize and --columns NEVER
// emit a credential or URL value: those columns are reported by NAME only,
// so their output is safe to hand to a walker or writer as a file.

import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import type {
  Confidence,
  CredentialSet,
  Detected,
  NormalizeResult,
  Role,
  RoleMap,
  Row,
  Table,
  TestCase,
  TestStep,
} from "./types.ts";

/** A sheet as a rectangle of raw cell text, before a header row is chosen. */
type Grid = string[][];

/** A file resolved to a grid, plus how it was read. */
interface SheetRead {
  kind: "xlsx" | "json" | "csv" | "tsv";
  grid: Grid;
  delimiter?: string;
}

/** The minimal ZIP reader surface the .xlsx path needs. */
interface Zip {
  entries: Map<string, { local: number; size: number; method: number }>;
  read: (name: string) => string | null;
}

// ── CSV ────────────────────────────────────────────────────────────────────
function parseRecords(text: string, delim: string): string[][] {
  const records: string[][] = [];
  let rec: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const len = text.length;
  const endField = () => {
    rec.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push(rec);
    rec = [];
  };
  while (i < len) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      i++;
    } else if (ch === delim) {
      endField();
      i++;
    } else if (ch === "\r" || ch === "\n") {
      endRecord();
      if (ch === "\r" && text[i + 1] === "\n") i++;
      i++;
    } else {
      field += ch;
      i++;
    }
  }
  if (field !== "" || rec.length > 0) endRecord();
  return records;
}

// Pick the delimiter that splits the first lines most consistently.
function sniffDelimiter(text: string): string {
  // Count delimiters per LOGICAL record (quote-aware, so a quoted multi-line
  // cell full of commas does not vote for ",").
  const sample = text.slice(0, 200000);
  const counts: Record<string, number[]> = {
    ",": [0],
    ";": [0],
    "\t": [0],
    "|": [0],
  };
  let quoted = false;
  let records = 0;
  for (let i = 0; i < sample.length && records < 15; i++) {
    const c = sample[i];
    if (c === '"') {
      if (quoted && sample[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (c === "\n" || c === "\r")) {
      if (c === "\r" && sample[i + 1] === "\n") i++;
      records++;
      for (const d in counts) counts[d]!.push(0);
    } else if (!quoted && c! in counts) counts[c!]![counts[c!]!.length - 1]!++;
  }
  let best = ",";
  let bestScore = 0;
  for (const [d, perRecord] of Object.entries(counts)) {
    const freq = new Map();
    for (const n of perRecord) if (n > 0) freq.set(n, (freq.get(n) ?? 0) + 1);
    let mode = 0;
    let modeCount = 0;
    for (const [n, f] of freq)
      if (f > modeCount || (f === modeCount && n > mode)) {
        modeCount = f;
        mode = n;
      }
    const score = modeCount * Math.log2(mode + 1);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe)
    return bytes.subarray(2).toString("utf16le");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  return bytes.toString("utf-8").replace(/^﻿/, "");
}

// ── XLSX (ZIP + SpreadsheetML, no dependencies) ───────────────────────────
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--)
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  return -1;
}

function openZip(buf: Buffer): Zip {
  const eocd = findEocd(buf);
  if (eocd < 0)
    throw new Error(
      "not a valid .xlsx (no ZIP end-of-central-directory record)",
    );
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === SIG_EOCD64_LOCATOR)
    throw new Error(
      ".xlsx uses ZIP64, which is not supported; re-save it as a standard .xlsx or .csv",
    );
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff)
    throw new Error(
      ".xlsx uses ZIP64, which is not supported; re-save it as a standard .xlsx or .csv",
    );
  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== SIG_CENTRAL) break;
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const size = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const local = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf-8");
    if (flags & 1)
      throw new Error(
        `workbook entry "${name}" is encrypted (password-protected file); save an unprotected copy`,
      );
    entries.set(name, { method, size, local });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const read = (name: string): string | null => {
    const e = entries.get(name);
    if (!e) return null;
    if (buf.readUInt32LE(e.local) !== SIG_LOCAL)
      throw new Error(`.xlsx entry "${name}" local header signature mismatch`);
    const start =
      e.local +
      30 +
      buf.readUInt16LE(e.local + 26) +
      buf.readUInt16LE(e.local + 28);
    const data = buf.subarray(start, start + e.size);
    if (e.method === 0) return data.toString("utf-8");
    if (e.method === 8) return inflateRawSync(data).toString("utf-8");
    throw new Error(
      `.xlsx entry "${name}" uses unsupported compression method ${e.method}`,
    );
  };
  return { entries, read };
}

function unescapeXml(t: string): string {
  return t
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_: string, h: string) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#([0-9]+);/g, (_: string, d: string) =>
      String.fromCodePoint(parseInt(d, 10)),
    )
    .replace(/&amp;/g, "&");
}

// Tool exports (Azure DevOps, Jira, the AiBuddy rich-text editor) store HTML
// inside cells: "<p>Menu &gt;&gt; Payments</p>". Decode its entities so the
// text reads as written; --normalize also strips the tags (htmlToText).
const HTML_TAG =
  /<\/?(p|br|div|span|li|ul|ol|b|i|u|strong|em|font|table|tr|td)\b[^>]*>/i;
function decodeHtmlEntities(t: string): string {
  return t
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_: string, h: string) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#([0-9]+);/g, (_: string, d: string) =>
      String.fromCodePoint(parseInt(d, 10)),
    )
    .replace(/&amp;/g, "&");
}
function htmlToText(t: string): string {
  if (!HTML_TAG.test(t)) return t;
  return t
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textRuns(xml: string): string {
  let v = "";
  for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g))
    v += unescapeXml(m[1]!);
  return v;
}

function sheetParts(zip: Zip): Map<string, string> {
  const map = new Map<string, string>();
  const wb = zip.read("xl/workbook.xml");
  const rels = zip.read("xl/_rels/workbook.xml.rels");
  if (!wb || !rels) return map;
  const targets = new Map();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]*)"/.exec(m[0])?.[1];
    const target = /\bTarget="([^"]*)"/.exec(m[0])?.[1];
    if (id && target)
      targets.set(
        id,
        target.startsWith("/") ? target.slice(1) : `xl/${target}`,
      );
  }
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /\bname="([^"]*)"/.exec(m[0])?.[1];
    const rid = /\br:id="([^"]*)"/.exec(m[0])?.[1];
    const target = rid && targets.get(rid);
    if (name !== undefined && target) map.set(unescapeXml(name), target);
  }
  return map;
}

function colIndex(letters: string): number {
  let n = 0;
  for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

function xlsxGrid(zip: Zip, tab?: string): Grid {
  const ssXml = zip.read("xl/sharedStrings.xml");
  const shared = ssXml
    ? [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1]!))
    : [];
  const parts = sheetParts(zip);
  let xml = null;
  if (tab !== undefined) {
    const part = parts.get(tab);
    if (!part)
      throw new Error(
        `.xlsx has no sheet named "${tab}"; available tabs: ${[...parts.keys()].join(", ") || "(none found)"}`,
      );
    xml = zip.read(part);
  } else {
    const first = [...parts.values()][0];
    xml = (first && zip.read(first)) || zip.read("xl/worksheets/sheet1.xml");
    if (!xml) {
      const any = [...zip.entries.keys()]
        .filter((n) => /^xl\/worksheets\/sheet.*\.xml$/.test(n))
        .sort()[0];
      if (any) xml = zip.read(any);
    }
  }
  if (!xml) throw new Error(".xlsx has no worksheet part");

  const grid: Grid = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rAttr = /\br="(\d+)"/.exec(rm[1]!)?.[1];
    const rowIdx = rAttr ? parseInt(rAttr, 10) - 1 : grid.length;
    const cells: string[] = [];
    let next = 0;
    for (const cm of (rm[2] ?? "").matchAll(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
    )) {
      const attrs = cm[1];
      const body = cm[2] ?? "";
      const ref = /\br="([A-Z]+)\d*"/.exec(attrs)?.[1];
      const col = ref ? colIndex(ref) : next;
      next = col + 1;
      const t = /\bt="([^"]*)"/.exec(attrs)?.[1];
      const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = "";
      if (t === "s") value = shared[parseInt(v ?? "", 10)] ?? "";
      else if (t === "inlineStr") value = textRuns(body);
      else if (v !== undefined) value = unescapeXml(v);
      cells[col] = value;
    }
    while (grid.length < rowIdx) grid.push([]);
    grid[rowIdx] = Array.from(cells, (c) => c ?? "");
  }
  // Merged cells hold their value in the top-left cell only; copy it DOWN the
  // rows the merge spans, so a merged "Test Case ID" or title reaches every
  // step row. Never across columns: that would copy one role into another.
  for (const mm of xml.matchAll(
    /<mergeCell\b[^>]*\bref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g,
  )) {
    const c0 = colIndex(mm[1]);
    const r0 = +mm[2] - 1;
    const c1 = colIndex(mm[3]);
    const r1 = +mm[4] - 1;
    const val = grid[r0]?.[c0] ?? "";
    if (val === "") continue;
    void c1;
    for (let r = r0 + 1; r <= r1; r++) {
      grid[r] ??= [];
      if ((grid[r][c0] ?? "") === "") grid[r][c0] = val;
    }
  }
  return grid.map((r) => Array.from(r ?? [], (c) => c ?? ""));
}

// ── JSON ───────────────────────────────────────────────────────────────────
function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v))
    return v
      .map((x, i) => {
        if (x === null || typeof x !== "object") return `${i + 1}. ${x ?? ""}`;
        const text = Object.values(x as object)
          .filter((y) => typeof y === "string" && y.trim())
          .join(" — ");
        return `${i + 1}. ${text}`;
      })
      .join("\n");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function jsonGrid(text: string): Grid {
  let data = JSON.parse(text);
  if (!Array.isArray(data)) {
    const key = Object.keys(data).find(
      (k) =>
        Array.isArray(data[k]) &&
        data[k].some((x: unknown) => x && typeof x === "object"),
    );
    if (!key)
      throw new Error(
        "JSON input must be an array of objects, or an object holding one",
      );
    data = data[key];
  }
  const rows = data.filter(
    (x: unknown) => x && typeof x === "object" && !Array.isArray(x),
  );
  const headers: string[] = [];
  for (const r of rows as Record<string, unknown>[])
    for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
  return [
    headers,
    ...rows.map((r: Record<string, unknown>) =>
      headers.map((h) => cellText(r[h])),
    ),
  ];
}

// ── file → grid ────────────────────────────────────────────────────────────
function readGrid(bytes: Buffer, tab?: string): SheetRead {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0xd0cf11e0)
    throw new Error(
      "legacy binary .xls (or another OLE file) is not supported; open it in Excel/Sheets and save as .xlsx or .csv",
    );
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === SIG_LOCAL) {
    const zip = openZip(bytes);
    if (/opendocument/.test(zip.read("mimetype") ?? ""))
      throw new Error(
        "OpenDocument (.ods) is not supported; save as .xlsx or .csv",
      );
    if (![...zip.entries.keys()].some((n) => n.startsWith("xl/")))
      throw new Error("this ZIP file is not an Excel workbook (.xlsx)");
    return { kind: "xlsx", grid: xlsxGrid(zip, tab) };
  }
  if (tab !== undefined)
    throw new Error(`tab selection ("${tab}") only applies to .xlsx files`);
  const text = decodeText(bytes);
  const t = text.trimStart();
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      return { kind: "json", grid: jsonGrid(text) };
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  const delim = sniffDelimiter(text);
  return {
    kind: delim === "\t" ? "tsv" : "csv",
    delimiter: delim,
    grid: parseRecords(text, delim),
  };
}

function listTabs(bytes: Buffer): string[] {
  if (!(bytes.length >= 4 && bytes.readUInt32LE(0) === SIG_LOCAL)) return [];
  return [...sheetParts(openZip(bytes)).keys()];
}

// ── column roles ───────────────────────────────────────────────────────────
// Matched against the header lowercased with everything but [a-z0-9#]
// removed ("Test Case ID" → "testcaseid"). Earlier patterns rank higher.
const norm = (h: unknown): string =>
  String(h ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9#]/g, "");

const ROLE_PATTERNS: Record<Role, RegExp[]> = {
  id: [
    /^(testcase|tc)(id|no|number|num|key|ref|#|code)$/,
    /^(test|case)(id|no|number|num|key|ref|#)$/,
    /^(issue|jira|workitem|testrail|zephyr|xray|qtest)?(key|id)$/,
    /^(scenario|requirement)(id|no|key)$/,
  ],
  td_id: [/^(testdata|td|data|dataset|datarow)(id|key|ref|name|set)$/],
  title: [
    /^(testcase|tc|test)?(title|name|summary)$/,
    /^(testcase|tc)$/,
    /^(test)?scenario(name|title)?$/,
    /^(testcase|tc|test)?description$/,
  ],
  steps: [
    /^(test)?steps?$/,
    /^(test)?steps?(step|description|details|actions?|text|todo)$/,
    /^(actions?|procedure|testprocedure|stepstoreproduce|stepstoexecute|executionsteps|stepaction|teststepaction|when)$/,
    /steps?$/,
  ],
  expected: [
    /^expected(result|results|outcome|output|behaviou?r|value)?s?$/,
    /^(test)?steps?expected(result|results)?$/,
    /^(verification|verificationpoints?|acceptancecriteria|then|result)$/,
    /expected(result|results|outcome)?$/,
  ],
  preconditions: [
    /^pre(conditions?|requisites?|reqs?)$/,
    /^(setup|given|assumptions?|preconditionsteps)$/,
  ],
  module: [
    /^(folder|module|feature|area|component|functionalarea|subfeature|submodule)$/,
    /^(testsuite|suite|section|epic|menu|navigation|navpath|screen|page|path|folderpath)$/,
  ],
  test_data: [
    /^(test)?data$/,
    /^(inputdata|inputs?|testinputs?|stepdata|testdatavalues|data(values|set))$/,
    /testdata$/,
  ],
  step_no: [/^(test)?step(no|number|num|#|id|seq|sequence|order)$/],
  url: [
    /^(application|app|base|environment|env|login|site|portal|start|entry)?url$/,
    /url$/,
  ],
};
const ROLE_ORDER: Role[] = [
  "id",
  "td_id",
  "url",
  "step_no",
  "steps",
  "expected",
  "title",
  "preconditions",
  "module",
  "test_data",
];
// Text roles never take a column whose values are all plain numbers (e.g. an
// Azure DevOps "Test Step" column holding 1, 2, 3).
const TEXT_ROLES = new Set(["steps", "expected", "title", "preconditions"]);

// A password column is <prefix><password-word><qualifier>, all optional but
// the word: "Password", "Approver Password", "Password 2", "Password__2" (a
// duplicate header), "Password (Checker)".
// ("pass" counts only as the whole header, so Passport/Bypass/Compass don't.)
const PASS_WORD = "(password|passwd|passcode|pwd)";
const PASS_RE = new RegExp(`^(.*?)${PASS_WORD}(\\d*|[a-z]*)$`);
const isPassword = (n: string): boolean =>
  PASS_RE.test(n) || /^pass\d*$/.test(n);
const USER_SUFFIXES = [
  "userid",
  "username",
  "user",
  "loginid",
  "login",
  "logonid",
  "logon",
  "email",
  "emailid",
  "useremail",
  "userlogin",
  "usercode",
];
// Only after a non-empty prefix: "Login ID" + "Login Password",
// "User Name" + "User Password", "Login" + "Login Password".
const PREFIXED_USER_SUFFIXES = ["id", "name", ""];
const EXTRA_SUFFIXES = [
  "companyid",
  "company",
  "fiid",
  "tenantid",
  "tenant",
  "orgid",
  "org",
  "organization",
  "domain",
  "bankid",
  "customerid",
  "corporateid",
  "clientid",
];
// Anything that smells like a secret anywhere in the header is withheld from
// --normalize / --strip-credentials output, paired or not.
const SECRETISH =
  /(password|passwd|pwd|passcode|secret|token|apikey)|^(otp|mfa|pass)\d*$|(otp|mfa|pin)\d*$/;
const baseHeader = (h: unknown): string =>
  String(h ?? "").replace(/__\d+$/, (m) => m.slice(2));

function credentialSets(headers: string[]): CredentialSet[] {
  const used = new Set<number>();
  const sets: CredentialSet[] = [];
  const n = headers.map((h) => norm(baseHeader(h)));
  headers.forEach((h, i) => {
    const m = n[i]!.match(PASS_RE) ?? n[i]!.match(/^()(pass)(\d*)$/);
    if (!m) return;
    const [, prefix, , qual] = m;
    // a qualifier that is not a number must be a role word, not "word" etc.
    if (qual && !/^\d+$/.test(qual) && qual.length < 3) return;
    const suffixes = prefix
      ? [...USER_SUFFIXES, ...PREFIXED_USER_SUFFIXES]
      : USER_SUFFIXES;
    const isUser = (j: number): boolean =>
      j !== i &&
      !used.has(j) &&
      !isPassword(n[j]!) &&
      suffixes.some(
        (s) =>
          n[j] === prefix + s + qual || (qual && n[j] === prefix + s + qual),
      );
    const userIdx = headers.findIndex((_: string, j: number) => isUser(j));
    const extra: string[] = [];
    headers.forEach((x: string, j: number) => {
      if (j === i || j === userIdx || used.has(j)) return;
      if (EXTRA_SUFFIXES.some((s) => n[j] === prefix + s + qual)) {
        extra.push(x);
        used.add(j);
      }
    });
    const label = [
      String(baseHeader(h))
        .replace(/__\d+$/, "")
        .replace(/(password|passwd|passcode|pwd|pass)[\s\S]*$/i, "")
        .replace(/[\s_\-.:(]+$/, "")
        .trim(),
      qual,
    ]
      .filter(Boolean)
      .join(" ");
    used.add(i);
    if (userIdx >= 0) used.add(userIdx);
    sets.push({
      role: label || "default",
      user: userIdx >= 0 ? headers[userIdx] : null,
      password: h,
      extra,
    });
  });
  // A username column with no password beside it is still a credential column.
  headers.forEach((h, j) => {
    const base = n[j]!.replace(/\d+$/, "");
    if (!used.has(j) && USER_SUFFIXES.includes(base))
      sets.push({ role: "default", user: h, password: null, extra: [] });
  });
  // the same role label twice ("default", "default") gets numbered
  const seen = new Map<string, number>();
  for (const s of sets) {
    const k = s.role.toLowerCase();
    const c = (seen.get(k) ?? 0) + 1;
    seen.set(k, c);
    if (c > 1) s.role = `${s.role} ${c}`;
  }
  return sets;
}

function allNumeric(rows: Row[], h: string): boolean {
  const vals = rows.map((r) => String(r[h] ?? "").trim()).filter(Boolean);
  return vals.length > 0 && vals.every((v) => /^\d+(\.\d+)?$/.test(v));
}

function detectRoles(headers: string[], rows: Row[]): Detected {
  const roles: RoleMap = {};
  const taken = new Set<string>();
  const creds = credentialSets(headers);
  for (const s of creds)
    for (const c of [s.user, s.password, ...s.extra]) if (c) taken.add(c);
  for (const role of ROLE_ORDER) {
    let best = null as { rank: number; idx: number; h: string } | null;
    ROLE_PATTERNS[role].forEach((re: RegExp, rank: number) => {
      headers.forEach((h: string, idx: number) => {
        if (!h || taken.has(h) || !re.test(norm(h))) return;
        if (TEXT_ROLES.has(role) && allNumeric(rows, h)) return;
        if (!best || rank < best.rank || (rank === best.rank && idx < best.idx))
          best = { rank, idx, h };
      });
    });
    if (best) {
      roles[role] = best.h;
      taken.add(best.h);
    }
  }
  // A step-shaped column skipped for holding only numbers is the step number.
  if (!roles.step_no) {
    const num = headers.find(
      (h) =>
        h &&
        !taken.has(h) &&
        ROLE_PATTERNS.steps[0]!.test(norm(h)) &&
        allNumeric(rows, h),
    );
    if (num) roles.step_no = num;
  }
  return { roles, credential_sets: creds };
}

// --map takes either a flat { role: "Header" } object or a sheet profile
// { header_row, tab, columns: { role: "Header" }, credentials: [{role,user,password,extra}] }.
// A null/"" value un-maps a role.
function applyMap(detected: Detected, map: any, headers: string[]): Detected {
  if (!map) return detected;
  const roles = { ...detected.roles };
  let creds = detected.credential_sets;
  const known = new Set(headers);
  const check = (h: unknown, key: string): void => {
    if (h !== null && h !== undefined && h !== "" && !known.has(h as string))
      throw new Error(
        `--map ${key}: no column named "${h}"; columns are: ${headers.filter(Boolean).join(" | ")}`,
      );
  };
  const cols = map.columns ?? map;
  for (const [k, v] of Object.entries(cols)) {
    if (
      [
        "header_row",
        "columns",
        "credentials",
        "tab",
        "user",
        "password",
      ].includes(k) ||
      k.startsWith("$")
    )
      continue;
    if (!(k in ROLE_PATTERNS))
      throw new Error(
        `--map: unknown role "${k}" (roles: ${Object.keys(ROLE_PATTERNS).join(", ")}, user, password, credentials)`,
      );
    check(v, k);
    if (v === null || v === "") delete roles[k as Role];
    else {
      for (const r of Object.keys(roles) as Role[])
        if (roles[r] === v && r !== k) delete roles[r];
      roles[k as Role] = v as string;
    }
  }
  if (map.credentials) {
    creds = map.credentials.map((c: any, i: number) => {
      check(c.user, `credentials[${i}].user`);
      check(c.password, `credentials[${i}].password`);
      return {
        role: c.role ?? "default",
        user: c.user ?? null,
        password: c.password ?? null,
        extra: c.extra ?? [],
      };
    });
  } else if (cols.user || cols.password) {
    check(cols.user, "user");
    check(cols.password, "password");
    creds = [
      {
        role: "default",
        user: cols.user ?? null,
        password: cols.password ?? null,
        extra: [],
      },
      ...creds.filter(
        (c: CredentialSet) =>
          c.password !== cols.password && c.user !== cols.user,
      ),
    ];
  }
  return { roles, credential_sets: creds };
}

// ── header row ─────────────────────────────────────────────────────────────
function rowScore(row: string[], idx: number): number {
  const cells = row.map((c) => String(c ?? "").trim()).filter(Boolean);
  if (cells.length === 0 || (cells.length < 2 && row.length > 1))
    return -Infinity;
  const hits = cells.filter(
    (c) =>
      PASS_RE.test(norm(c)) ||
      Object.values(ROLE_PATTERNS).some((ps) =>
        ps.some((re) => re.test(norm(c))),
      ),
  ).length;
  const shortText = cells.filter(
    (c) => c.length <= 60 && !/^[\d.,:/\- ]+$/.test(c) && !c.includes("\n"),
  ).length;
  const unique = new Set(cells).size === cells.length ? 2 : 0;
  return hits * 10 + shortText + unique - idx * 0.25;
}

function pickHeaderRow(grid: Grid): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const s = rowScore(grid[i] ?? [], i);
    if (s > bestScore) {
      bestScore = s;
      best = i;
    }
  }
  return best;
}

function toTable(grid: Grid, headerIdx: number): Table {
  const raw = (grid[headerIdx] ?? []).map((h) => String(h ?? "").trim());
  while (raw.length && raw[raw.length - 1] === "") raw.pop();
  const headers: string[] = [];
  const seen = new Map<string, number>();
  const duplicates: string[] = [];
  raw.forEach((h, i) => {
    if (h === "") return headers.push(`Column ${i + 1}`);
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    headers.push(n === 1 ? h : `${h}__${n}`);
    if (n === 2) duplicates.push(h);
  });
  const rows: Row[] = [];
  const rowNumbers: number[] = [];
  for (let r = headerIdx + 1; r < grid.length; r++) {
    const rec = grid[r] ?? [];
    if (rec.every((c) => String(c ?? "").trim() === "")) continue;
    // exports sometimes repeat the header row mid-sheet
    if (raw.length && raw.every((h, i) => String(rec[i] ?? "").trim() === h))
      continue;
    const row: Row = {};
    headers.forEach((k, j) => {
      const v = String(rec[j] ?? "");
      row[k] = HTML_TAG.test(v) ? decodeHtmlEntities(v) : v;
    });
    rows.push(row);
    rowNumbers.push(r + 1);
  }
  return { headers, rows, rowNumbers, duplicates };
}

// ── normalize ──────────────────────────────────────────────────────────────
// A list item starts with "1." / "1)" / "Step 1:" / a bullet. "-Login" (no
// space) counts — AiBuddy sheets write steps that way.
const MARKER =
  /^\s*(?:(?:step\s*)?\d+\s*[.):\-](?!\d)|step\s*\d+\s*[:.)\-]?|[-•*–·▪●])\s*/i;

function splitItems(text: string): string[] {
  const t = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!t) return [];
  const lines = t.split("\n");
  const isItem = (l: string): boolean =>
    MARKER.test(l) && l.replace(MARKER, "").trim() !== "";
  if (lines.filter(isItem).length < 2) return [t];
  const items: string[] = [];
  for (const line of lines) {
    if (isItem(line)) items.push(line.replace(MARKER, "").trim());
    else if (line.trim() !== "") {
      if (items.length) items[items.length - 1] += `\n${line.trim()}`;
      else items.push(line.trim());
    }
  }
  return items;
}

function isSensitive(
  h: string,
  creds: CredentialSet[],
  roles: RoleMap,
): boolean {
  if (
    creds.some((c) => c.user === h || c.password === h || c.extra.includes(h))
  )
    return true;
  if (roles.url === h) return true;
  const n = norm(baseHeader(h));
  return SECRETISH.test(n) || /url\d*$/.test(n);
}

function normalize(
  table: Table,
  detected: Detected,
  tcFilter: string[] | null,
): NormalizeResult {
  const { roles, credential_sets: creds } = detected;
  const get = (row: Row, role: Role): string =>
    roles[role] ? htmlToText(String(row[roles[role]!] ?? "")).trim() : "";
  const mapped = new Set(Object.values(roles));
  const extraCols = table.headers.filter(
    (h) => !mapped.has(h) && !isSensitive(h, creds, roles),
  );
  const warnings: string[] = [];
  const tcs: TestCase[] = [];
  let cur: TestCase | null = null;

  table.rows.forEach((row, i) => {
    const sheetRow = table.rowNumbers[i];
    const id = get(row, "id");
    const content = (
      ["title", "steps", "expected", "preconditions", "test_data"] as Role[]
    ).some((r) => get(row, r) !== "");
    if (!id && !content) return;
    // With an id column: a new id starts a TC, a blank or repeated id
    // continues the current one (row-per-step exports). Without one: one row,
    // one TC.
    if (!cur || (roles.id ? id !== "" && id !== cur.id : true)) {
      cur = {
        id: id || `ROW-${sheetRow}`,
        title: "",
        module: "",
        preconditions: "",
        steps: [],
        expected: [],
        test_data: "",
        extra: {},
        source_rows: [],
      };
      if (!id) cur.id_synthesized = true;
      tcs.push(cur);
    }
    cur.source_rows.push(sheetRow);
    for (const f of ["title", "module"] as const)
      if (!cur[f] && get(row, f)) cur[f] = get(row, f);
    const pre = get(row, "preconditions");
    if (pre && !cur.preconditions.includes(pre))
      cur.preconditions = cur.preconditions
        ? `${cur.preconditions}\n${pre}`
        : pre;
    const data = get(row, "test_data");
    if (data && !cur.test_data.includes(data))
      cur.test_data = cur.test_data ? `${cur.test_data}\n${data}` : data;
    for (const h of extraCols) {
      const v = htmlToText(String(row[h] ?? "")).trim();
      if (!v) continue;
      cur.extra ??= {};
      if (cur.extra[h] === undefined) cur.extra[h] = v;
      else if (!cur.extra[h]!.split("\n").includes(v)) cur.extra[h] += `\n${v}`;
    }

    const stepItems = splitItems(get(row, "steps"));
    const expItems = splitItems(get(row, "expected"));
    cur.expected.push(...expItems);
    if (stepItems.length) {
      const pair = expItems.length === stepItems.length;
      stepItems.forEach((action, k) => {
        const step: TestStep = { n: cur!.steps.length + 1, action };
        const last = k === stepItems.length - 1;
        if (pair) step.expected = expItems[k]!;
        else if (last && expItems.length) step.expected = expItems.join("\n");
        if (last && data) step.data = data;
        cur!.steps.push(step);
      });
    } else if (
      expItems.length &&
      cur.steps.length &&
      cur.source_rows.length > 1
    ) {
      // an expected-only continuation row belongs to the step above it
      const prev = cur.steps[cur.steps.length - 1]!;
      prev.expected = prev.expected
        ? `${prev.expected}\n${expItems.join("\n")}`
        : expItems.join("\n");
    }
  });
  for (const tc of tcs)
    if (!Object.keys(tc.extra ?? {}).length) delete tc.extra;

  const ids = tcs.map((t) => t.id);
  const dupIds = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
  if (dupIds.length)
    warnings.push(
      `test-case id(s) appear in non-adjacent rows and were kept as separate TCs: ${dupIds.slice(0, 10).join(", ")}`,
    );
  if (!roles.id)
    warnings.push(
      "no test-case id column found — ids were synthesized as ROW-<sheet row>; confirm the mapping or pass --map",
    );
  if (!roles.steps)
    warnings.push("no steps column found — confirm the mapping or pass --map");
  if (!roles.expected)
    warnings.push(
      "no expected-result column found — verifications cannot be tied to the sheet",
    );

  let selected = tcs;
  if (tcFilter) {
    const byLower = new Map(tcs.map((t) => [t.id.toLowerCase(), t]));
    selected = [];
    const missing = [];
    for (const w of tcFilter) {
      const hit = tcs.find((t) => t.id === w) ?? byLower.get(w.toLowerCase());
      if (hit) selected.push(hit);
      else missing.push(w);
    }
    if (missing.length)
      warnings.push(`--tc ids not found in the sheet: ${missing.join(", ")}`);
  }
  const multi = tcs.filter((t) => t.source_rows.length > 1).length;
  return {
    layout:
      multi === 0
        ? "row-per-tc"
        : multi === tcs.length
          ? "row-per-step"
          : "mixed",
    tcs: selected,
    total_tcs: tcs.length,
    extraCols,
    warnings,
  };
}

// ── --compact: the hand-off form ───────────────────────────────────────────
// Measured on a real run (2026-11-13): five normalized TCs pretty-printed to
// 41 KB — `source_rows`, empty fields, a `format` block repeated per chunk,
// and 2-space indentation — and that file sat in a walker's context for 350
// model requests. The hand-off needs what a walker reads and nothing else.
// Same data, never reshaped: a field is dropped only when it is empty.
const isEmpty = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === "object" &&
    !Array.isArray(v) &&
    Object.keys(v as object).length === 0);

function slimTestCase(tc: TestCase): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tc)) {
    if (k === "source_rows" || isEmpty(v)) continue;
    if (k === "steps")
      out.steps = (v as TestStep[]).map((s) =>
        Object.fromEntries(Object.entries(s).filter(([, x]) => !isEmpty(x))),
      );
    else if (k === "extra")
      out.extra = Object.fromEntries(
        Object.entries(v as Record<string, string>).filter(
          ([, x]) => !isEmpty(x),
        ),
      );
    else out[k] = v;
  }
  if (isEmpty(out.extra)) delete out.extra;
  return out;
}

/** One TC per line, minified: readable to a model, a third of the pretty form. */
function compactNormalized(
  format: Record<string, unknown>,
  tcs: TestCase[],
): string {
  const head = {
    columns: format.columns,
    credential_columns: (format.credential_columns as CredentialSet[]).map(
      (c) => ({
        role: c.role,
        user: c.user,
        password: c.password,
        ...(c.extra.length ? { extra: c.extra } : {}),
      }),
    ),
    url_columns: format.url_columns,
    ...(Array.isArray(format.warnings) && format.warnings.length
      ? { warnings: format.warnings }
      : {}),
  };
  const lines = tcs.map((tc) => JSON.stringify(slimTestCase(tc)));
  return `${JSON.stringify(head).slice(0, -1)},"tcs":[\n${lines.join(",\n")}\n]}`;
}

function confidence(roles: RoleMap): Confidence {
  if (roles.steps && roles.id && roles.expected) return "high";
  if (roles.steps && (roles.id || roles.title)) return "medium";
  return "low";
}

// ── CLI ────────────────────────────────────────────────────────────────────
function parseArgs(argv: string[]): Record<string, any> {
  const withValue = new Set(["--header-row", "--map", "--tc", "--tab"]);
  const opts: Record<string, any> & { positional: string[] } = {
    positional: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (withValue.has(a)) {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = argv[++i];
    } else if (a.startsWith("--")) opts[a.slice(2)] = true;
    else opts.positional.push(a);
  }
  return opts;
}

function loadMap(spec: string | null): any {
  if (!spec) return null;
  const s = spec.trim();
  return JSON.parse(s.startsWith("{") ? s : readFileSync(s, "utf8"));
}

function main(): void {
  let opts!: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const [file, tabPos] = opts.positional;
  if (!file) {
    console.error(
      "usage: node parse-sheet.ts <file.xlsx|.csv|.tsv|.json> [tab] [--list-tabs | --normalize [--compact] | --columns]\n" +
        "         [--header-row N] [--map '<json>'|<file>] [--tc ID,ID] [--strip-credentials]",
    );
    process.exit(2);
  }
  try {
    const bytes = readFileSync(file);
    if (opts["list-tabs"]) {
      console.log(JSON.stringify({ tabs: listTabs(bytes) }, null, 1));
      return;
    }
    const map = loadMap(opts.map);
    const tab = opts.tab ?? tabPos ?? map?.tab ?? undefined;
    const src = readGrid(bytes, tab);
    const headerRowOpt = opts["header-row"] ?? map?.header_row;
    let headerIdx;
    if (headerRowOpt !== undefined && headerRowOpt !== null) {
      headerIdx = parseInt(headerRowOpt, 10) - 1;
      if (!(headerIdx >= 0))
        throw new Error(
          `--header-row must be a 1-based row number, got "${headerRowOpt}"`,
        );
    } else headerIdx = pickHeaderRow(src.grid);
    const table = toTable(src.grid, headerIdx);
    const detected = applyMap(
      detectRoles(table.headers, table.rows),
      map,
      table.headers,
    );
    if (table.duplicates.length)
      console.error(
        `warning: duplicate column header(s) ${table.duplicates.map((h) => `"${h}"`).join(", ")} — the FIRST keeps the plain key; later ones are keyed <name>__2. Check which column your data is really in.`,
      );
    if (headerIdx > 0 && (headerRowOpt === undefined || headerRowOpt === null))
      console.error(
        `note: header row detected at row ${headerIdx + 1}; ${headerIdx} row(s) above it were skipped`,
      );

    const credNames = detected.credential_sets;
    const urlCols = table.headers.filter(
      (h) => h === detected.roles.url || /url$/.test(norm(h)),
    );
    const tcFilter = opts.tc
      ? String(opts.tc)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null;

    if (opts.normalize || opts.columns) {
      const n = normalize(table, detected, tcFilter);
      const { url: _url, ...contentRoles } = detected.roles;
      const format: Record<string, unknown> = {
        file_type: src.kind,
        ...(src.delimiter && src.delimiter !== ","
          ? { delimiter: src.delimiter === "\t" ? "TAB" : src.delimiter }
          : {}),
        tab: tab ?? null,
        header_row: headerIdx + 1,
        layout: n.layout,
        columns: contentRoles,
        missing: (["id", "title", "steps", "expected"] as Role[]).filter(
          (r) => !detected.roles[r],
        ),
        confidence: confidence(detected.roles),
        credential_columns: credNames,
        url_columns: urlCols,
        unmapped_columns: n.extraCols,
        total_tcs: n.total_tcs,
        warnings: n.warnings,
      };
      if (opts.columns) {
        format.headers = table.headers;
        format.sample_ids = n.tcs.slice(0, 5).map((t) => t.id);
        console.log(JSON.stringify(format, null, 1));
      } else if (opts.compact) console.log(compactNormalized(format, n.tcs));
      else console.log(JSON.stringify({ format, tcs: n.tcs }, null, 1));
      return;
    }

    let { headers, rows } = table;
    let rowNumbers = table.rowNumbers;
    if (tcFilter) {
      // Same TC grouping as --normalize: a row with a blank id continues the
      // TC above it; ids match case-insensitively; ROW-<n> means sheet row n.
      const want = new Set(tcFilter.map((t) => t.toLowerCase()));
      const idCol = detected.roles.id;
      const keep: number[] = [];
      const found = new Set<string>();
      let current: string | null = null;
      rows.forEach((r, i) => {
        const id = idCol ? String(r[idCol] ?? "").trim() : "";
        if (id) current = id.toLowerCase();
        else if (!idCol) current = `row-${table.rowNumbers[i]}`;
        if (current && want.has(current)) {
          keep.push(i);
          found.add(current);
        }
      });
      rows = keep.map((i) => table.rows[i]!);
      rowNumbers = keep.map((i) => table.rowNumbers[i]!);
      const missing = tcFilter.filter((t) => !found.has(t.toLowerCase()));
      if (missing.length)
        console.error(
          `warning: --tc ids not found in the sheet: ${missing.join(", ")}`,
        );
    }
    if (opts["strip-credentials"]) {
      const drop = new Set(
        headers.filter((h) => isSensitive(h, credNames, detected.roles)),
      );
      headers = headers.filter((h) => !drop.has(h));
      rows = rows.map((r) =>
        Object.fromEntries(Object.entries(r).filter(([k]) => !drop.has(k))),
      );
    }
    const out: Record<string, unknown> = {
      headers,
      rows,
      row_numbers: rowNumbers,
      header_row: headerIdx + 1,
      roles: detected.roles,
      credential_sets: credNames,
      url_columns: urlCols,
    };
    if (table.duplicates.length) out.duplicateHeaders = table.duplicates;
    console.log(JSON.stringify(out, null, 1));
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}

main();
