#!/usr/bin/env node
/**
 * doc-extract.ts — turn the documents a test design is based on into plain
 * text the designer can read: BRDs, PRDs, user stories, API specs, process
 * notes, spreadsheets, slide decks.
 *
 * WHY THIS EXISTS
 * ---------------
 * A model reads text. A .docx is a zip of XML, a .pdf is a page-description
 * language, an OpenAPI file is a graph of $refs. Converting them once,
 * deterministically, means the designer reads each source exactly once, as
 * clean text, and an unreadable file is reported up front instead of being
 * silently skipped.
 *
 * SUPPORTED
 *   text        .txt .md .markdown .rst .adoc .feature .log .csv .tsv .xml .yaml .yml
 *   html        .html .htm (tags stripped, headings/lists/tables kept)
 *   word        .docx .docm (headings, lists, tables)      — zero-dependency
 *   slides      .pptx (per slide, speaker notes)           — zero-dependency
 *   opendoc     .odt .odp                                  — zero-dependency
 *   sheets      .xlsx .xlsm (every tab, via parse-sheet.ts)
 *   pdf         .pdf via `pdftotext` (poppler) when installed
 *   rtf         .rtf (control words stripped)
 *   api specs   OpenAPI 3 / Swagger 2 (.json, or .yaml read as text),
 *               Postman collections (.json): a structured endpoint summary
 *               (methods, parameters, required fields, types, enums,
 *               min/max/length/pattern, response codes) — the raw material
 *               for boundary and negative tests
 * NOT SUPPORTED (reported, with the fix): legacy binary .doc/.xls/.ppt,
 * images, scanned PDFs with no text layer, archives.
 *
 * USAGE
 *   node doc-extract.ts <file|dir> [<file|dir> …] --out <dir>
 *
 * Writes <out>/NN-<slug>.txt per readable document and <out>/docs.json (the
 * manifest: file, format, status ok|partial|unsupported, chars, sha256,
 * text_file, note). Prints the manifest. Exit 0 when at least one document
 * was read, 1 when none was, 2 usage.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeXml, docxText, odfText, pptxText } from "./office.ts";
import { runTool, sh, slug } from "./support.ts";

export interface ExtractedDoc {
  file: string;
  format: string;
  status: "ok" | "partial" | "unsupported";
  text: string;
  note: string;
}

const TEXT = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".rst",
  ".adoc",
  ".feature",
  ".log",
  ".csv",
  ".tsv",
  ".xml",
  ".yaml",
  ".yml",
  ".text",
]);
const LEGACY: Record<string, string> = {
  ".doc": ".docx",
  ".xls": ".xlsx",
  ".ppt": ".pptx",
};
const IMAGES = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".svg",
  ".heic",
]);

function htmlText(html: string): string {
  return decodeXml(
    html
      .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "")
      .replace(
        /<h([1-6])\b[^>]*>/gi,
        (_, n: string) => `\n${"#".repeat(Number(n))} `,
      )
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<\/(td|th)>/gi, " | ")
      .replace(/<tr\b[^>]*>/gi, "\n| ")
      .replace(/<(br|\/p|\/div|\/h[1-6]|\/ul|\/ol|\/table)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " "),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function rtfText(rtf: string): string {
  return rtf
    .replace(/\{\\\*[^{}]*\}/g, "")
    .replace(/\\par[d]?\b ?/g, "\n")
    .replace(/\\tab\b ?/g, "\t")
    .replace(/\\'([0-9a-f]{2})/gi, (_, h: string) =>
      String.fromCharCode(parseInt(h, 16)),
    )
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/[{}]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type Json = Record<string, any>;

/** Constraints of a JSON-schema node as one short phrase: "string, 1–50 chars, pattern ^[A-Z]". */
function constraints(s: Json | undefined): string {
  if (!s) return "";
  const bits: string[] = [];
  const type =
    s.type ??
    (s.enum ? "enum" : s.properties ? "object" : s.items ? "array" : "");
  if (type) bits.push(Array.isArray(type) ? type.join("|") : String(type));
  if (s.format) bits.push(`format ${s.format}`);
  if (s.enum)
    bits.push(
      `one of ${s.enum.map((e: unknown) => JSON.stringify(e)).join(", ")}`,
    );
  if (s.minLength !== undefined || s.maxLength !== undefined)
    bits.push(`length ${s.minLength ?? 0}–${s.maxLength ?? "∞"}`);
  if (s.minimum !== undefined || s.maximum !== undefined)
    bits.push(
      `range ${s.exclusiveMinimum === true ? ">" : ""}${s.minimum ?? "-∞"}–${s.exclusiveMaximum === true ? "<" : ""}${s.maximum ?? "∞"}`,
    );
  if (typeof s.exclusiveMinimum === "number")
    bits.push(`> ${s.exclusiveMinimum}`);
  if (typeof s.exclusiveMaximum === "number")
    bits.push(`< ${s.exclusiveMaximum}`);
  if (s.minItems !== undefined || s.maxItems !== undefined)
    bits.push(`items ${s.minItems ?? 0}–${s.maxItems ?? "∞"}`);
  if (s.pattern) bits.push(`pattern ${s.pattern}`);
  if (s.nullable) bits.push("nullable");
  if (s.default !== undefined)
    bits.push(`default ${JSON.stringify(s.default)}`);
  if (s.example !== undefined) bits.push(`e.g. ${JSON.stringify(s.example)}`);
  return bits.join(", ");
}

function deref(
  spec: Json,
  node: Json | undefined,
  seen = new Set<string>(),
): Json | undefined {
  if (!node || typeof node !== "object" || typeof node.$ref !== "string")
    return node;
  const ref: string = node.$ref;
  if (seen.has(ref) || !ref.startsWith("#/"))
    return { description: `(${ref})` };
  seen.add(ref);
  let cur: any = spec;
  for (const part of ref.slice(2).split("/"))
    cur = cur?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  return deref(spec, cur, seen);
}

function schemaLines(
  spec: Json,
  s: Json | undefined,
  indent: string,
  depth: number,
  seen: Set<string>,
): string[] {
  const node = deref(spec, s, new Set(seen));
  if (!node) return [];
  const out: string[] = [];
  const all = [...(node.allOf ?? []), node].map(
    (x: Json) => deref(spec, x, new Set(seen)) ?? {},
  );
  const props: Record<string, Json> = Object.assign(
    {},
    ...all.map((x: Json) => x.properties ?? {}),
  );
  const required = new Set<string>(all.flatMap((x: Json) => x.required ?? []));
  if (!Object.keys(props).length) {
    const c = constraints(node);
    if (node.items)
      out.push(
        `${indent}- items: ${constraints(deref(spec, node.items))}`,
        ...(depth < 3
          ? schemaLines(spec, node.items, `${indent}  `, depth + 1, seen)
          : []),
      );
    else if (c) out.push(`${indent}- ${c}`);
    for (const k of ["oneOf", "anyOf"] as const)
      if (node[k])
        out.push(
          `${indent}- ${k}: ${node[k].map((x: Json) => x.$ref ?? constraints(x)).join(" | ")}`,
        );
    return out;
  }
  for (const [name, raw] of Object.entries(props)) {
    const p = deref(spec, raw, new Set(seen)) ?? {};
    out.push(
      `${indent}- ${name}${required.has(name) ? " (required)" : ""}: ${constraints(p)}${p.description ? ` — ${String(p.description).split("\n")[0]}` : ""}`,
    );
    if (
      depth < 3 &&
      (p.properties || p.allOf || (p.items && deref(spec, p.items)?.properties))
    ) {
      out.push(
        ...schemaLines(
          spec,
          p.items ?? p,
          `${indent}  `,
          depth + 1,
          new Set([...seen, String(raw.$ref ?? "")]),
        ),
      );
    }
  }
  return out;
}

export function summarizeOpenApi(spec: Json): string {
  const lines: string[] = [];
  const v = spec.openapi
    ? `OpenAPI ${spec.openapi}`
    : `Swagger ${spec.swagger}`;
  lines.push(
    `# API: ${spec.info?.title ?? "untitled"} (${v}, version ${spec.info?.version ?? "?"})`,
  );
  if (spec.info?.description)
    lines.push("", String(spec.info.description).trim());
  const servers = (spec.servers ?? [])
    .map((s: Json) => s.url)
    .concat(
      spec.host
        ? [
            `${(spec.schemes ?? ["https"])[0]}://${spec.host}${spec.basePath ?? ""}`,
          ]
        : [],
    );
  if (servers.length) lines.push("", `Servers: ${servers.join(", ")}`);
  const sec =
    spec.components?.securitySchemes ?? spec.securityDefinitions ?? {};
  if (Object.keys(sec).length)
    lines.push(
      "",
      `Security schemes: ${Object.entries(sec)
        .map(
          ([k, s]: [string, any]) =>
            `${k} (${s.type}${s.scheme ? ` ${s.scheme}` : ""}${s.in ? ` in ${s.in}` : ""})`,
        )
        .join(", ")}`,
    );
  for (const [path, item] of Object.entries<Json>(spec.paths ?? {})) {
    for (const method of [
      "get",
      "post",
      "put",
      "patch",
      "delete",
      "head",
      "options",
    ]) {
      const op = item[method] as Json | undefined;
      if (!op) continue;
      lines.push(
        "",
        `## ${method.toUpperCase()} ${path}${op.operationId ? `  (${op.operationId})` : ""}`,
      );
      if (op.summary || op.description)
        lines.push(
          String(op.summary ?? op.description)
            .trim()
            .split("\n")[0]!,
        );
      if (op.security?.length === 0) lines.push("Security: none (public)");
      else if (op.security)
        lines.push(
          `Security: ${op.security.map((s: Json) => Object.keys(s).join("+")).join(" or ")}`,
        );
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(
        (p: Json) => deref(spec, p) ?? {},
      );
      const bodyParam = params.find((p) => p.in === "body");
      const plain = params.filter((p) => p.in !== "body");
      if (plain.length) {
        lines.push("Parameters:");
        for (const p of plain)
          lines.push(
            `- ${p.name} in ${p.in}${p.required ? " (required)" : ""}: ${constraints(p.schema ?? p)}${p.description ? ` — ${String(p.description).split("\n")[0]}` : ""}`,
          );
      }
      const body = op.requestBody ? deref(spec, op.requestBody) : bodyParam;
      if (body) {
        const content = body.content
          ? Object.entries<Json>(body.content)[0]
          : undefined;
        lines.push(
          `Request body${body.required ? " (required)" : ""}${content ? ` [${content[0]}]` : ""}:`,
        );
        lines.push(
          ...schemaLines(
            spec,
            content ? content[1].schema : body.schema,
            "  ",
            0,
            new Set(),
          ),
        );
      }
      const responses = Object.entries<Json>(op.responses ?? {});
      if (responses.length) {
        lines.push("Responses:");
        for (const [code, r0] of responses) {
          const r = deref(spec, r0) ?? {};
          lines.push(
            `- ${code}: ${String(r.description ?? "").split("\n")[0]}`,
          );
        }
      }
    }
  }
  return lines.join("\n");
}

export function summarizePostman(col: Json): string {
  const lines = [`# API collection: ${col.info?.name ?? "untitled"} (Postman)`];
  const walk = (items: Json[], prefix: string) => {
    for (const it of items ?? []) {
      if (it.item) {
        walk(it.item, `${prefix}${it.name} / `);
        continue;
      }
      const r = it.request ?? {};
      const url = typeof r.url === "string" ? r.url : (r.url?.raw ?? "");
      lines.push("", `## ${r.method ?? "GET"} ${url}  (${prefix}${it.name})`);
      if (r.description)
        lines.push(
          String(
            typeof r.description === "string"
              ? r.description
              : (r.description.content ?? ""),
          ).split("\n")[0]!,
        );
      for (const q of r.url?.query ?? [])
        lines.push(`- query ${q.key}${q.disabled ? " (optional)" : ""}`);
      if (r.body?.mode === "raw" && r.body.raw)
        lines.push(
          "Body example:",
          "```",
          String(r.body.raw).slice(0, 1500),
          "```",
        );
      for (const ex of it.response ?? [])
        lines.push(
          `- example response ${ex.code ?? ""} ${ex.name ?? ""}`.trimEnd(),
        );
    }
  };
  walk(col.item ?? [], "");
  return lines.join("\n");
}

function jsonDoc(raw: string): { text: string; format: string } {
  let j: Json;
  try {
    j = JSON.parse(raw);
  } catch {
    return { text: raw, format: "json (unparsed)" };
  }
  if ((j.openapi || j.swagger) && j.paths)
    return {
      text: summarizeOpenApi(j),
      format: j.openapi ? "openapi" : "swagger",
    };
  if (j.info && Array.isArray(j.item))
    return { text: summarizePostman(j), format: "postman" };
  return { text: JSON.stringify(j, null, 2), format: "json" };
}

function sheetText(path: string): ExtractedDoc {
  const tabs = runTool("parse-sheet", [path, "--list-tabs"]);
  if (tabs.status !== 0)
    return {
      file: path,
      format: "xlsx",
      status: "unsupported",
      text: "",
      note: tabs.stderr.trim().split("\n")[0] ?? "unreadable workbook",
    };
  const parts: string[] = [];
  for (const t of (JSON.parse(tabs.stdout).tabs as string[]) ?? []) {
    const r = runTool("parse-sheet", [path, t]);
    if (r.status !== 0) {
      parts.push(`## ${t}\n(unreadable: ${r.stderr.trim().split("\n")[0]})`);
      continue;
    }
    const raw = JSON.parse(r.stdout) as {
      headers: string[];
      rows: Record<string, string>[];
    };
    parts.push(
      [
        `## ${t}`,
        raw.headers.join("\t"),
        ...raw.rows.map((row) =>
          raw.headers
            .map((h) => String(row[h] ?? "").replace(/\s*\n\s*/g, " / "))
            .join("\t"),
        ),
      ].join("\n"),
    );
  }
  return {
    file: path,
    format: "xlsx",
    status: "ok",
    text: parts.join("\n\n"),
    note: "",
  };
}

export function extractDocument(path: string): ExtractedDoc {
  const ext = extname(path).toLowerCase();
  const fail = (format: string, note: string): ExtractedDoc => ({
    file: path,
    format,
    status: "unsupported",
    text: "",
    note,
  });
  try {
    if (LEGACY[ext])
      return fail(
        ext.slice(1),
        `legacy binary format — save it as ${LEGACY[ext]} and run again`,
      );
    if (IMAGES.has(ext))
      return fail(
        "image",
        "images are not read — add the information as text, or export the diagram's labels",
      );
    if (ext === ".docx" || ext === ".docm")
      return {
        file: path,
        format: "docx",
        status: "ok",
        text: docxText(readFileSync(path)),
        note: "",
      };
    if (ext === ".pptx")
      return {
        file: path,
        format: "pptx",
        status: "ok",
        text: pptxText(readFileSync(path)),
        note: "",
      };
    if (ext === ".odt" || ext === ".odp")
      return {
        file: path,
        format: ext.slice(1),
        status: "ok",
        text: odfText(readFileSync(path)),
        note: "",
      };
    if (ext === ".xlsx" || ext === ".xlsm") return sheetText(path);
    if (ext === ".pdf") {
      const r = sh("pdftotext", ["-layout", "-enc", "UTF-8", path, "-"], {
        timeoutMs: 120_000,
      });
      if (r.status === null && !r.stdout)
        return fail(
          "pdf",
          "pdftotext is not installed — install poppler (macOS: brew install poppler; Windows: choco install poppler; Linux: apt install poppler-utils), or save the PDF as .docx",
        );
      if (r.status !== 0)
        return fail(
          "pdf",
          `pdftotext failed: ${r.stderr.trim().split("\n")[0]}`,
        );
      const text = r.stdout
        .replace(/\f/g, "\n\n")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
      const pages = Math.max(1, r.stdout.split("\f").length - 1);
      if (text.replace(/\s/g, "").length < 40 * pages)
        return {
          file: path,
          format: "pdf",
          status: "partial",
          text,
          note: "very little text per page — probably scanned; OCR it or ask for the source document",
        };
      return { file: path, format: "pdf", status: "ok", text, note: "" };
    }
    const raw = readFileSync(path, "utf8").replace(/^﻿/, "");
    if (ext === ".json") {
      const j = jsonDoc(raw);
      return {
        file: path,
        format: j.format,
        status: "ok",
        text: j.text,
        note: "",
      };
    }
    if (ext === ".html" || ext === ".htm")
      return {
        file: path,
        format: "html",
        status: "ok",
        text: htmlText(raw),
        note: "",
      };
    if (ext === ".rtf")
      return {
        file: path,
        format: "rtf",
        status: "ok",
        text: rtfText(raw),
        note: "",
      };
    if (TEXT.has(ext)) {
      const api =
        /^\s*(openapi|swagger)\s*:/m.test(raw) && /^paths\s*:/m.test(raw);
      return {
        file: path,
        format: api ? "openapi (yaml, read as text)" : ext.slice(1),
        status: "ok",
        text: raw,
        note: "",
      };
    }
    const printable = raw
      .slice(0, 4000)
      .replace(/[\x20-\x7E\s -￿]/g, "").length;
    if (raw.length && printable < 20)
      return {
        file: path,
        format: ext.slice(1) || "text",
        status: "ok",
        text: raw,
        note: "unknown extension, read as text",
      };
    return fail(
      ext.slice(1) || "binary",
      "not a document format AI Lens can read — export it as .docx, .pdf, .md or .txt",
    );
  } catch (e) {
    return fail(
      ext.slice(1),
      (e as Error).message.split("\n")[0] ?? "unreadable",
    );
  }
}

/** Files under the given paths, one level of directory recursion, hidden and Office lock files skipped. */
export function collectDocs(paths: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string, depth: number) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      if (depth > 2) return;
      for (const f of readdirSync(p).sort())
        if (!f.startsWith(".") && !f.startsWith("~$"))
          walk(join(p, f), depth + 1);
    } else out.push(resolve(p));
  };
  for (const p of paths) {
    if (!existsSync(p)) throw new Error(`no such file or folder: ${p}`);
    walk(p, 0);
  }
  return [...new Set(out)];
}

export interface ManifestEntry {
  file: string;
  format: string;
  status: ExtractedDoc["status"];
  chars: number;
  sha256: string;
  text_file: string | null;
  note: string;
}

export function extractAll(paths: string[], outDir: string): ManifestEntry[] {
  mkdirSync(outDir, { recursive: true });
  const manifest: ManifestEntry[] = [];
  collectDocs(paths).forEach((file, i) => {
    const d = extractDocument(file);
    const sha256 = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
    let textFile: string | null = null;
    if (d.status !== "unsupported" && d.text.trim()) {
      textFile = join(
        outDir,
        `${String(i + 1).padStart(2, "0")}-${slug(basename(file)).slice(0, 60)}.txt`,
      );
      writeFileSync(
        textFile,
        `SOURCE: ${basename(file)} (${d.format})\n\n${d.text}\n`,
      );
    }
    manifest.push({
      file,
      format: d.format,
      status:
        d.text.trim() || d.status === "unsupported" ? d.status : "unsupported",
      chars: d.text.length,
      sha256,
      text_file: textFile,
      note:
        d.text.trim() || d.status === "unsupported"
          ? d.note
          : d.note || "no text found",
    });
  });
  writeFileSync(join(outDir, "docs.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const oi = args.indexOf("--out");
  const out = oi >= 0 ? args[oi + 1] : undefined;
  const paths = args.filter((a, i) => a !== "--out" && i !== oi + 1);
  if (!out || !paths.length) {
    console.error(
      "usage: node doc-extract.ts <file|dir> [<file|dir> …] --out <dir>",
    );
    process.exit(2);
  }
  try {
    const m = extractAll(paths, resolve(out));
    console.log(JSON.stringify(m, null, 2));
    process.exit(m.some((d) => d.status !== "unsupported") ? 0 : 1);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
