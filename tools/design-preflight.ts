#!/usr/bin/env node
/**
 * design-preflight.ts — the whole `/design-tests` preflight in ONE process.
 *
 * Reads the documents a test design is based on (any mix of formats, via
 * doc-extract.ts), syncs the product KB, finds an earlier requirement set for
 * the same documents, lists existing test cases to avoid duplicating, and
 * writes the designer's brief. The orchestrator then spends model requests
 * only on the design itself (docs/credits.md: one preflight, one agent, one
 * verify).
 *
 * The KB is optional: with no config or no kb_repo the design still runs, from
 * the documents alone, and nothing is written to a KB.
 *
 * USAGE
 *   node design-preflight.ts <doc|dir> [<doc|dir> …] [--docs a,b] [--product KEY]
 *        [--name SET] [--prefix TC] [--existing SHEET] [--out DIR] [--dest DIR]
 *        [--config FILE] [--no-kb] [--no-kb-sync]
 *
 * OUTPUT (stdout, JSON): ready, product, name, prefix, kb {path, head, reuse},
 * docs [{file, format, status, chars, note}], existing_tcs, files {…},
 * checks[], warnings[]. Exit 0 ready, 1 a check failed, 2 usage.
 *
 * FILES (under --out, default ./ai-lens-design/<set>-<stamp>):
 *   preflight.json            everything above, for design-verify.ts
 *   docs/NN-<doc>.txt         each readable document as text; docs/docs.json the manifest
 *   designer-brief.md         the designer's brief: paths, contract, settings
 *   kb-index.md               the product KB's entry list (screens, rules) — read-only
 *   requirements.json         ONLY when the KB holds this set for the same documents: reuse it
 *   requirements-previous.json  when the documents changed since: keep unchanged IDs
 *   existing-tcs.json         ids + titles of test cases already written (--existing)
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { extractAll } from "./doc-extract.ts";
import {
  AUTOMATION,
  REQ_KINDS,
  REQ_PRIORITIES,
  TC_PRIORITIES,
  TC_TYPES,
  TECHNIQUES,
  readSet,
} from "./design-kb.ts";
import {
  PreflightError,
  git,
  gitDirty,
  gitHead,
  gitReachable,
  isGitRepo,
  loadConfig,
  parseArgv,
  pickProduct,
  runTool,
  slug,
  stamp,
} from "./support.ts";
import type { Check } from "./support.ts";
import type { ProductConfig } from "./types.ts";

let opts: Record<string, string | true>;
let positional: string[];
try {
  ({ opts, positional } = parseArgv(process.argv.slice(2), [
    "--docs",
    "--product",
    "--name",
    "--prefix",
    "--existing",
    "--out",
    "--dest",
    "--config",
  ]));
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const str = (k: string): string | null =>
  typeof opts[k] === "string" ? (opts[k] as string) : null;
const docArgs = [
  ...positional,
  ...(str("docs")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) ?? []),
];
if (!docArgs.length) {
  console.error(
    "usage: node design-preflight.ts <doc|dir> [<doc|dir> …] [--product KEY] [--name SET] [--prefix TC] [--existing SHEET] [--out DIR] [--dest DIR]",
  );
  process.exit(2);
}

const checks: Check[] = [];
const warnings: string[] = [];
const ok = (name: string, detail: string) =>
  checks.push({ name, ok: true, detail });
const fail: (name: string, detail: string) => never = (name, detail) => {
  checks.push({ name, ok: false, detail });
  throw new PreflightError(name, detail);
};
const out: Record<string, unknown> = { checks, warnings };

try {
  // 1. names and folders
  const name = slug(
    str("name") ?? basename(docArgs[0]!).replace(/\.[^.]+$/, ""),
  );
  const prefix =
    (str("prefix") ?? "TC")
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "TC";
  const outDir = resolve(
    str("out") ?? join("ai-lens-design", `${name}-${stamp()}`),
  );
  const dest = resolve(str("dest") ?? outDir);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(dest, { recursive: true });
  out.name = name;
  out.prefix = prefix;

  // 2. config + product (optional: the documents alone are enough to design from)
  let key: string | null = null;
  let product: ProductConfig | null = null;
  try {
    const { path, config } = loadConfig(str("config"));
    ({ key, product } = pickProduct(config, str("product")));
    ok("config", `${path} → product ${key}`);
  } catch (e) {
    if (str("product")) throw e;
    warnings.push(
      `no product config (${(e as Error).message.split(" — ")[0]}) — designing from the documents alone; nothing is written to a KB`,
    );
  }
  out.product = key;

  // 3. KB: read-only sync now; design-verify writes .requirements/ at the end
  let kb: string | null = null;
  let kbHead: string | null = null;
  let reuse: "same-documents" | "documents-changed" | "none" = "none";
  if (product?.kb_repo && !opts["no-kb"]) {
    kb = resolve(product.kb_repo);
    if (!isGitRepo(kb)) fail("kb", `${kb} is not a git repository`);
    if (!gitHead(kb))
      fail(
        "kb",
        `${kb} has no commits — the KB must be created with an initial commit`,
      );
    const dirty = gitDirty(kb);
    const reach = gitReachable(kb);
    if (dirty.length)
      warnings.push(
        `KB clone is dirty (${dirty.length} path(s)) — another run may be live; design-verify will not commit until it is clean`,
      );
    if (!reach.ok)
      warnings.push(
        `KB origin: ${reach.detail} — the requirements push at the end will fail until it is fixed`,
      );
    if (!opts["no-kb-sync"] && reach.ok && !dirty.length) {
      const p = git(kb, ["pull", "--ff-only"], 60_000);
      if (p.status !== 0)
        warnings.push(
          `KB pull --ff-only failed: ${p.stderr.trim().split("\n")[0]}`,
        );
    }
    kbHead = gitHead(kb);
    const idx = runTool("kb-brief", ["--kb", kb, "--index"]);
    writeFileSync(
      join(outDir, "kb-index.md"),
      idx.status === 0 && idx.stdout.trim()
        ? idx.stdout
        : "(the KB has no product entries yet)\n",
    );
    ok("kb", `${kb} @ ${kbHead?.slice(0, 10)}`);
  } else if (product && !product.kb_repo)
    warnings.push(
      `product ${key} has no kb_repo — designing without KB grounding; nothing is written to a KB`,
    );

  // 4. documents → text
  const manifest = extractAll(docArgs, join(outDir, "docs"));
  const readable = manifest.filter((d) => d.status !== "unsupported");
  for (const d of manifest.filter((d) => d.status !== "ok"))
    warnings.push(`${basename(d.file)}: ${d.status} — ${d.note}`);
  if (!readable.length)
    fail(
      "docs",
      `none of the ${manifest.length} file(s) could be read (see docs/docs.json)`,
    );
  const chars = readable.reduce((a, d) => a + d.chars, 0);
  if (chars > 300_000)
    warnings.push(
      `${chars.toLocaleString()} characters of source text — large designs cost more credits; consider one feature's documents per run`,
    );
  ok(
    "docs",
    `${readable.length} of ${manifest.length} document(s) read, ${chars.toLocaleString()} characters`,
  );
  out.docs = manifest.map((d) => ({
    file: basename(d.file),
    format: d.format,
    status: d.status,
    chars: d.chars,
    note: d.note || undefined,
  }));

  // 5. an earlier requirement set for this name
  if (kb) {
    const prev = readSet(kb, name);
    if (prev) {
      const now = readable
        .map((d) => d.sha256)
        .sort()
        .join(",");
      const then = prev.sources
        .map((s) => s.sha256)
        .sort()
        .join(",");
      reuse = now === then ? "same-documents" : "documents-changed";
      writeFileSync(
        join(
          outDir,
          reuse === "same-documents"
            ? "requirements.json"
            : "requirements-previous.json",
        ),
        JSON.stringify({ requirements: prev.requirements }, null, 2),
      );
      ok(
        "requirements",
        reuse === "same-documents"
          ? `reusing ${prev.requirements.length} requirements from the KB (documents unchanged)`
          : `documents changed since the KB's set of ${prev.requirements.length} — keep IDs for unchanged requirements`,
      );
    }
  }
  out.kb = kb ? { path: kb, head: kbHead, reuse } : null;

  // 6. existing test cases, to extend rather than duplicate
  let existing = 0;
  const ex = str("existing");
  if (ex) {
    const p = resolve(ex);
    if (!existsSync(p)) fail("existing", `no such file: ${p}`);
    const n = runTool("parse-sheet", [p, "--normalize", "--compact"]);
    if (n.status !== 0)
      fail(
        "existing",
        `parse-sheet could not read it: ${n.stderr.trim().split("\n")[0]}`,
      );
    const tcs = (
      JSON.parse(n.stdout) as {
        tcs: { id: string; title?: string; module?: string }[];
      }
    ).tcs;
    writeFileSync(
      join(outDir, "existing-tcs.json"),
      JSON.stringify(
        tcs.map((t) => ({
          id: t.id,
          title: t.title ?? "",
          module: t.module ?? "",
        })),
        null,
        2,
      ),
    );
    existing = tcs.length;
    ok(
      "existing",
      `${existing} existing test case(s) to extend, not duplicate`,
    );
  }
  out.existing_tcs = existing;

  const files = {
    out: outDir,
    dest,
    preflight: join(outDir, "preflight.json"),
    brief: join(outDir, "designer-brief.md"),
    docs: join(outDir, "docs", "docs.json"),
    kb_index: kb ? join(outDir, "kb-index.md") : null,
    requirements: join(outDir, "requirements.json"),
    test_cases: join(outDir, "test-cases.jsonl"),
    test_data: join(outDir, "test-data.jsonl"),
    questions: join(outDir, "questions.md"),
    existing: existing ? join(outDir, "existing-tcs.json") : null,
    previous:
      reuse === "documents-changed"
        ? join(outDir, "requirements-previous.json")
        : null,
  };
  out.files = files;
  out.sources = readable.map((d) => ({
    file: basename(d.file),
    sha256: d.sha256,
  }));
  out.kb_path = kb;
  out.ready = true;
  writeFileSync(
    join(outDir, "designer-brief.md"),
    brief({
      name,
      prefix,
      kb,
      reuse,
      readable: readable.map((d) => ({
        file: basename(d.file),
        format: d.format,
        text: d.text_file!,
      })),
      files,
      existing,
    }),
  );
  writeFileSync(files.preflight, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ ...out, sources: undefined }));
} catch (e) {
  if (e instanceof PreflightError) {
    out.ready = false;
    out.failed = { check: e.check, detail: e.message };
    console.log(JSON.stringify(out));
    process.exit(1);
  }
  console.error(String((e as Error).stack ?? e));
  process.exit(2);
}

function brief(b: {
  name: string;
  prefix: string;
  kb: string | null;
  reuse: string;
  readable: { file: string; format: string; text: string }[];
  files: Record<string, string | null>;
  existing: number;
}): string {
  const f = b.files;
  return `# Designer brief — ${b.name}

This brief is already checked. Do not re-derive it; do not re-read the source
files — the text files below are the documents.

## Sources (read each once, in full)

${b.readable.map((d) => `- \`${d.text}\` — ${d.file} (${d.format})`).join("\n")}

## Requirements

${
  b.reuse === "same-documents"
    ? `\`${f.requirements}\` already holds this set's requirements, extracted from these
exact documents. **Reuse it as is** — same IDs — and go straight to design.`
    : b.reuse === "documents-changed"
      ? `The documents changed since the last design. \`${f.previous}\` holds the previous
requirements: keep the ID of every requirement that still says the same
thing, give new requirements new IDs after the highest one, and set
\`in_scope: false\` with a note for any that no longer applies. Write the
result to \`${f.requirements}\`.`
      : `Write the inventory to \`${f.requirements}\` first, then design from it.`
}

## Product knowledge (read-only)

${
  b.kb
    ? `The product KB is at \`${b.kb}\`; its entry list is in \`${f.kb_index}\`. Use it for the
real screen names, field labels, option lists and roles the explorer verified:
\`node tools/kb-brief.ts --kb ${b.kb} --match "<term>"\` or \`--section <entry> "<heading>"\`.
**Never write to the KB** — design-verify records the requirements there.`
    : "No product KB is configured: design from the documents alone, using their wording."
}
${b.existing ? `\n## Existing test cases\n\n\`${f.existing}\` lists ${b.existing} test case(s) already written. Do not duplicate them; where a requirement is already covered, say so in questions.md instead of writing another.\n` : ""}
## Your output — four files, nothing else

- \`${f.requirements}\` — \`{"requirements":[{"id":"REQ-001","kind":"…","priority":"…","in_scope":true,"text":"…","source":"<file> §<section>","note":""}]}\`
- \`${f.test_cases}\` — one JSON object per line:
  \`{"id":"${b.prefix}-001","feature":"…","title":"…","priority":"P1","type":"positive","technique":"equivalence-partitioning","requirements":["REQ-001"],"preconditions":"…","steps":[{"action":"…","expected":"…"}],"data_set":"TD-001","automation":"ui"}\`
- \`${f.test_data}\` — one JSON object per line:
  \`{"id":"TD-001","role":"<login role NAME or empty>","values":{"<Field label>":"<value>"},"purpose":"<why these values>"}\`
- \`${f.questions}\` — one \`- \` bullet per open question, ambiguity, contradiction or assumption, each naming the requirement or document section.

Allowed values — kind: ${REQ_KINDS.join(", ")} · requirement priority: ${REQ_PRIORITIES.join(", ")} ·
test priority: ${TC_PRIORITIES.join(", ")} · type: ${TC_TYPES.join(", ")} ·
technique: ${TECHNIQUES.join(", ")} · automation: ${AUTOMATION.join(", ")}.
Test case IDs are \`${b.prefix}-001\`, \`${b.prefix}-002\`, … in order.

You write no spreadsheet and no KB entry: the caller's \`design-verify.ts\`
checks these files, then builds the sheet and records the requirements.
`;
}
