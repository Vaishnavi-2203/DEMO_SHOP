#!/usr/bin/env node
/**
 * explore-preflight.ts — the whole `/explore` batch preflight in ONE process.
 *
 * WHY THIS EXISTS
 * ---------------
 * Measured on a real Kiro run (2026-11-13): the orchestrator spent 94 model
 * requests on a 20-TC exploration — a shell call per git command, per parser
 * invocation, per brief, per chunk file, then dozens of file reads to write
 * the chunk briefs by hand — each request paid at the main session's full
 * context. None of that needs judgment. This tool does it all deterministically
 * and prints ONE compact summary; the orchestrator's remaining jobs are the two
 * that do need it: registering the login on the browser, and deciding what to
 * do with each chunk's verified result.
 *
 * It never prints a credential value. The one credential-bearing artifact it
 * produces (login-fill.js) is written by login-fill.ts under the same contract
 * as before: scratch only, mode 0600, deleted when the batch ends.
 *
 * USAGE
 *   node explore-preflight.ts --product <key> --sheet <file> [--tab <name>]
 *        [--tc ID,ID] [--chunk-size 3] [--call-budget 25] [--out <dir>]
 *        [--report-dir <dir>] [--screens a,b] [--config <file>]
 *        [--no-kb-sync] [--no-login-fill] [--no-mutation] [--no-emit-locators]
 *        [--max-minutes-per-tc N]
 *
 * OUTPUT (stdout, JSON): product, kb {path, head (KB_BASE), format, dirty,
 * reachable, pulled}, sheet {mapping, confidence, needs_confirmation, tcs,
 * chunks[]}, credentials {source, roles|keys — NAMES}, login {slots}, brief
 * {file, bytes}, files {…}, checks[], warnings[]. Exit 0 ready, 1 a check
 * failed (its name and detail are in the JSON), 2 usage.
 *
 * FILES (under --out, default a fresh temp dir):
 *   preflight.json        everything below, for explore-verify.ts
 *   tcs.json              every in-scope TC, compact form
 *   chunk-N/tcs.json      that chunk's TCs, compact form
 *   chunk-N/brief.md      the walker's brief — paths, settings, slot map (names)
 *   kb-brief.md           the KB read (kb-brief.ts output)
 *   observe.js            the in-page observation library (observe.ts)
 *   login-fill.js         the login page script (login-fill.ts) — values inside
 *   residue.md            created empty; explore-verify.ts appends per chunk
 *   verdicts.jsonl        NOT created: the walker appends one line per TC
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  PreflightError,
  chunk,
  classifyTabs,
  filesDirOf,
  uploadsIn,
  git,
  gitDirty,
  gitHead,
  gitReachable,
  isGitRepo,
  kbLayout,
  loadConfig,
  parseArgv,
  pickProduct,
  runTool,
  slug,
  today,
} from "./support.ts";
import { describeLogin } from "./auth.ts";
import type { Check, UploadRef } from "./support.ts";
import type { CredentialSet } from "./types.ts";

let opts: Record<string, string | true>;
try {
  ({ opts } = parseArgv(process.argv.slice(2), [
    "--product",
    "--sheet",
    "--tab",
    "--tc",
    "--chunk-size",
    "--call-budget",
    "--out",
    "--report-dir",
    "--screens",
    "--config",
    "--max-minutes-per-tc",
  ]));
} catch (e) {
  console.error(String((e as Error).message));
  process.exit(2);
}
const str = (k: string): string | null =>
  typeof opts[k] === "string" ? (opts[k] as string) : null;
const sheet = str("sheet");
if (!sheet) {
  console.error(
    "usage: node explore-preflight.ts --product <key> --sheet <file> [--tab T] [--tc ID,ID] [--chunk-size 3] [--out DIR] …",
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
  // 1. config + product
  const { path: configPath, config } = loadConfig(str("config"));
  const { key, product } = pickProduct(config, str("product"));
  ok("config", configPath);
  out.product = key;
  const d = config.defaults ?? {};
  const settings = {
    max_minutes_per_tc: Number(
      str("max-minutes-per-tc") ?? d.max_minutes_per_tc ?? 10,
    ),
    mutation: opts["no-mutation"]
      ? false
      : ((product as any).mutation ?? d.mutation ?? true),
    emit_locators: opts["no-emit-locators"]
      ? false
      : ((product as any).emit_locators ?? d.emit_locators ?? true),
    chunk_size: Number(str("chunk-size") ?? (d as any).chunk_size ?? 3),
    call_budget: Number(
      str("call-budget") ?? (d as any).call_budget_per_tc ?? 25,
    ),
  };
  out.settings = settings;

  // 2. KB
  const kb = product.kb_repo
    ? resolve(product.kb_repo)
    : fail("kb", `product "${key}" has no kb_repo — run /setup`);
  if (!isGitRepo(kb))
    fail("kb", `${kb} is not a git repository (clone the team's KB)`);
  if (!gitHead(kb))
    fail(
      "kb",
      `${kb} has no commits — the KB must be created with an initial commit`,
    );
  const dirty = gitDirty(kb);
  const reach = gitReachable(kb);
  let pulled = false;
  if (dirty.length)
    warnings.push(
      `KB clone is dirty (${dirty.length} path(s)) — decide: leftover knowledge to push, or another walk live?`,
    );
  if (!reach.ok)
    warnings.push(
      `KB origin: ${reach.detail} — the walk can run; the push at the end will fail until it is fixed`,
    );
  if (!opts["no-kb-sync"] && reach.ok && !dirty.length) {
    const p = git(kb, ["pull", "--ff-only"], 60_000);
    if (p.status === 0) pulled = true;
    else
      warnings.push(
        `KB pull --ff-only failed: ${p.stderr.trim().split("\n")[0]}`,
      );
  }
  const kbBase = gitHead(kb)!;
  const format = kbLayout(kb);
  ok(
    "kb",
    `${kb} @ ${kbBase.slice(0, 10)} (${format}${pulled ? ", pulled" : ""}${dirty.length ? ", DIRTY" : ""})`,
  );
  out.kb = {
    path: kb,
    head: kbBase,
    format: product.kb_format ?? (format === "empty" ? "okf" : format),
    dirty,
    reachable: reach.ok,
    reachable_detail: reach.detail,
    pulled,
  };

  // 3. sheet
  const sheetPath = resolve(sheet);
  if (!existsSync(sheetPath)) fail("sheet", `no such file: ${sheetPath}`);
  const map = product.sheet ? JSON.stringify(product.sheet) : null;
  const tab = str("tab") ?? product.sheet?.tab ?? null;
  const common = [
    sheetPath,
    ...(tab ? [tab] : []),
    ...(map ? ["--map", map] : []),
  ];
  const cols = runTool("parse-sheet", [...common, "--columns"]);
  if (cols.status !== 0)
    fail(
      "sheet",
      `parse-sheet --columns failed: ${cols.stderr.trim().split("\n")[0]}`,
    );
  const colInfo = JSON.parse(cols.stdout);
  const tcArg = str("tc");
  const norm = runTool("parse-sheet", [
    ...common,
    "--normalize",
    "--compact",
    ...(tcArg ? ["--tc", tcArg] : []),
  ]);
  if (norm.status !== 0)
    fail(
      "sheet",
      `parse-sheet --normalize failed: ${norm.stderr.trim().split("\n")[0]}`,
    );
  const normalized = JSON.parse(norm.stdout) as {
    tcs: { id: string; title?: string; module?: string }[];
    warnings?: string[];
  };
  for (const w of normalized.warnings ?? []) warnings.push(`sheet: ${w}`);
  if (!normalized.tcs.length)
    fail(
      "sheet",
      tcArg
        ? `none of --tc ${tcArg} found in the sheet`
        : "the sheet has no test cases",
    );
  const needsConfirmation = !map && colInfo.confidence !== "high";
  if (needsConfirmation)
    warnings.push(
      `column mapping confidence is ${colInfo.confidence} (missing: ${(colInfo.missing ?? []).join(", ") || "none"}) — confirm it with the user before walking`,
    );
  ok(
    "sheet",
    `${normalized.tcs.length} TC(s) in scope, mapping ${map ? "from config" : `detected (${colInfo.confidence})`}`,
  );
  out.sheet = {
    path: sheetPath,
    tab,
    mapping: colInfo.columns,
    confidence: colInfo.confidence,
    headers: needsConfirmation ? colInfo.headers : undefined,
    needs_confirmation: needsConfirmation,
    credential_columns: colInfo.credential_columns,
    url_columns: colInfo.url_columns,
    tcs: normalized.tcs.map((t) => t.id),
  };

  // 4. out dir + files
  const outDir = str("out")
    ? resolve(str("out")!)
    : mkdtempSync(join(tmpdir(), `ailens-explore-${slug(key)}-`));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "tcs.json"), norm.stdout);
  const reportDir = str("report-dir")
    ? resolve(str("report-dir")!)
    : dirname(sheetPath);
  mkdirSync(reportDir, { recursive: true });
  const base = basename(sheetPath).replace(/\.[^.]+$/, "");
  const reports = {
    md: join(reportDir, `${base}-exploration-report.md`),
    csv: join(reportDir, `${base}-exploration-report.csv`),
  };
  const verdicts = join(outDir, "verdicts.jsonl");
  const residue = join(outDir, "residue.md");
  if (!existsSync(residue))
    writeFileSync(
      residue,
      "# Residue and prior verdicts (appended per chunk by explore-verify.ts)\n\n(nothing yet)\n",
    );

  // 5. KB brief
  const screens = str("screens");
  const briefArgs = [
    "--kb",
    kb,
    "--max-bytes",
    "24000",
    ...(screens ? ["--screens", screens] : []),
  ];
  const brief = runTool("kb-brief", briefArgs);
  let briefText =
    brief.status === 0
      ? brief.stdout
      : `# KB brief\n\n(no KB entries yet — ${brief.stderr.trim().split("\n")[0] || "empty KB"}; everything you verify is new knowledge)\n`;
  writeFileSync(join(outDir, "kb-brief.md"), briefText);
  ok(
    "brief",
    `${Buffer.byteLength(briefText)} bytes${screens ? ` for ${screens}` : " (whole KB, capped)"}`,
  );
  out.brief = {
    file: join(outDir, "kb-brief.md"),
    bytes: Buffer.byteLength(briefText),
  };

  // 6. observe.js
  const observe = runTool("observe", ["--out", join(outDir, "observe.js")]);
  if (observe.status !== 0) fail("observe", observe.stderr.trim());

  // 7. credentials → login-fill (names only ever leave this step)
  // Logins live on the test-case tab, or — the common layout — on a separate
  // test-data tab (script-gen and script-run already read it via
  // credentialSource). Only the credential overrides of the sheet profile apply
  // there: its `columns` describe the TC tab.
  let sets = (colInfo.credential_columns as CredentialSet[]).filter(
    (c) => c.user && c.password,
  );
  let credTab = tab;
  let credMap = map;
  if (!sets.length) {
    const td = classifyTabs(sheetPath, tab).find(
      (t) => t.kind === "test-data" && t.credential_roles.length,
    );
    if (td) {
      const tdMap = product.sheet?.credentials?.length
        ? JSON.stringify({ credentials: product.sheet.credentials })
        : null;
      const c = runTool("parse-sheet", [
        sheetPath,
        td.name,
        ...(tdMap ? ["--map", tdMap] : []),
        "--columns",
      ]);
      if (c.status === 0) {
        sets = (
          JSON.parse(c.stdout).credential_columns as CredentialSet[]
        ).filter((x) => x.user && x.password);
        credTab = td.name;
        credMap = tdMap;
      }
    }
  }
  const envRef = product.credentials;
  let credentials: Record<string, unknown>;
  let loginOut = "";
  // A `login` block (auth.ts) replaces user/password detection: stages of
  // fields (phone + OTP, email + code, TOTP, several steps) or no login at all.
  const plan = product.login;
  const planUsesSheet =
    !!plan &&
    (JSON.stringify(plan.stages ?? []).includes('"sheet:') ||
      (plan.url ?? "").startsWith("sheet:") ||
      !plan.url);
  const planTab = plan
    ? (classifyTabs(sheetPath, tab).find((t) => t.kind === "test-data")?.name ??
      tab)
    : null;
  if (plan) sets = [];
  // A sheet can carry the credential COLUMNS with empty cells — /design-tests
  // writes them that way on purpose. Then the product's own credentials entry
  // signs in, exactly as for a sheet with no credential columns at all.
  if (sets.length && !opts["no-login-fill"]) {
    const lfArgs = [
      "--sheet",
      sheetPath,
      ...(credTab ? ["--tab", credTab] : []),
      ...(credMap ? ["--map", credMap] : []),
      "--tc",
      normalized.tcs.map((t) => t.id).join(","),
      "--out",
      join(outDir, "login-fill.js"),
    ];
    let lf = runTool("login-fill", lfArgs);
    // Some TCs carry their own values and others have empty cells (a designed
    // sheet: deliberate wrong values beside ordinary sign-ins). The empty ones
    // sign in with the product's credentials entry.
    const fb =
      envRef?.env_file &&
      envRef.user_key &&
      envRef.pass_key &&
      existsSync(resolve(envRef.env_file))
        ? [
            "--env",
            resolve(envRef.env_file),
            "--fallback-user-key",
            envRef.user_key,
            "--fallback-pass-key",
            envRef.pass_key,
            ...(envRef.url_key ? ["--url-key", envRef.url_key] : []),
          ]
        : [];
    if (
      lf.status === 0 &&
      fb.length &&
      /MISSING \(empty user\/password cell/.test(lf.stdout)
    )
      lf = runTool("login-fill", [...fb, ...lfArgs]);
    if (lf.status === 0) loginOut = lf.stdout.trim();
    else if (
      /no complete credential set/i.test(lf.stderr) &&
      envRef?.env_file
    ) {
      warnings.push(
        `the "${credTab}" tab's credential columns are empty for these TCs — signing in with the product's credentials entry instead`,
      );
      sets = [];
    } else
      fail(
        "login-fill",
        lf.stderr.trim().split("\n")[0] ?? "login-fill failed",
      );
  }
  if (plan) {
    credentials = {
      source: plan.mode === "none" ? "none" : "plan",
      login: describeLogin(plan),
    };
    if (!opts["no-login-fill"]) {
      const lf = runTool("login-fill", [
        "--plan",
        JSON.stringify(plan),
        ...(planUsesSheet
          ? [
              "--sheet",
              sheetPath,
              ...(planTab ? ["--tab", planTab] : []),
              "--tc",
              normalized.tcs.map((t) => t.id).join(","),
            ]
          : []),
        ...(envRef?.env_file
          ? [
              "--env",
              resolve(envRef.env_file),
              ...(envRef.url_key ? ["--url-key", envRef.url_key] : []),
            ]
          : []),
        "--out",
        join(outDir, "login-fill.js"),
      ]);
      if (lf.status !== 0)
        fail(
          "login-fill",
          lf.stderr.trim().split("\n")[0] ?? "login-fill failed",
        );
      loginOut = lf.stdout.trim();
    }
  } else if (sets.length) {
    credentials = {
      source: "sheet",
      tab: credTab,
      roles: sets.map((c) => c.role),
      columns: sets.map((c) => ({
        role: c.role,
        user: c.user,
        password: c.password,
        extra: c.extra,
      })),
    };
  } else if (envRef?.env_file) {
    const envFile = resolve(envRef.env_file);
    if (!existsSync(envFile))
      fail(
        "credentials",
        `env file ${envFile} not found (product.credentials.env_file)`,
      );
    const keys = new Set(
      readFileSync(envFile, "utf8")
        .split("\n")
        .map((l) => l.split("=")[0]!.trim())
        .filter((k) => k && !k.startsWith("#")),
    );
    const need = [envRef.url_key, envRef.user_key, envRef.pass_key].filter(
      Boolean,
    ) as string[];
    const missing = need.filter((k) => !keys.has(k));
    if (missing.length)
      fail(
        "credentials",
        `env file lacks key(s) ${missing.join(", ")} (names only were checked)`,
      );
    credentials = {
      source: "env",
      env_file: envFile,
      keys: {
        url: envRef.url_key,
        user: envRef.user_key,
        password: envRef.pass_key,
      },
    };
    if (!opts["no-login-fill"]) {
      const lf = runTool("login-fill", [
        "--env",
        envFile,
        "--slot",
        `A=${envRef.user_key}:${envRef.pass_key}`,
        ...(envRef.url_key ? ["--url-key", envRef.url_key] : []),
        "--out",
        join(outDir, "login-fill.js"),
      ]);
      if (lf.status !== 0)
        fail(
          "login-fill",
          lf.stderr.trim().split("\n")[0] ?? "login-fill failed",
        );
      loginOut = lf.stdout.trim();
    }
  } else {
    fail(
      "credentials",
      "the sheet has no credential columns and the product has no `credentials` entry — a NAMED finding: ask where the logins live, never hunt for a .env",
    );
  }
  ok(
    "credentials",
    `${(credentials as any).source}${loginOut ? ", login-fill generated" : ""}`,
  );
  out.credentials = credentials;
  // The sheet profile's `columns` describe the TC tab; only its credential
  // overrides (and the header row, same tab) are meaningful to the secret scan.
  const sameTab = credTab === tab;
  const scanMap = product.sheet
    ? {
        ...(sameTab && product.sheet.header_row
          ? { header_row: product.sheet.header_row }
          : {}),
        ...(product.sheet.credentials?.length
          ? { credentials: product.sheet.credentials }
          : {}),
      }
    : null;
  out.credential_source = {
    sheet: sets.length || planUsesSheet ? sheetPath : null,
    tab: sets.length ? credTab : planUsesSheet ? planTab : null,
    map: scanMap && Object.keys(scanMap).length ? scanMap : null,
    env_file: envRef?.env_file ? resolve(envRef.env_file) : null,
  };
  out.login = {
    mechanism: loginOut ? "A" : "none",
    file: loginOut ? join(outDir, "login-fill.js") : null,
    slots: loginOut,
  };

  // 7b. test data on a separate tab — the common layout keeps it next to the
  // logins, not on the TC tab. The parser strips credential and URL columns;
  // the rest of each TC's row rides along with the TC as `test_data_tab`, so
  // the walker uses the sheet's values instead of finding the TC tab empty and
  // filling its own (measured 2026-11-17: a product name the store does not
  // sell came back `correct` with a substituted product).
  const tdFor = new Map<
    string,
    { tab: string; values: Record<string, string> }
  >();
  const tdTabName =
    classifyTabs(sheetPath, tab).find(
      (t) => t.kind === "test-data" && t.name !== tab,
    )?.name ?? null;
  if (tdTabName) {
    const td = runTool("parse-sheet", [
      sheetPath,
      tdTabName,
      "--strip-credentials",
    ]);
    const tdCols = runTool("parse-sheet", [sheetPath, tdTabName, "--columns"]);
    if (td.status === 0 && tdCols.status === 0) {
      const raw = JSON.parse(td.stdout) as { rows: Record<string, string>[] };
      const roles =
        (JSON.parse(tdCols.stdout) as { columns: Record<string, string> })
          .columns ?? {};
      const tcKey = new Map<string, string>();
      if (colInfo.columns?.id && colInfo.columns?.td_id) {
        const tcRaw = runTool("parse-sheet", [
          sheetPath,
          ...(tab ? [tab] : []),
          "--strip-credentials",
        ]);
        if (tcRaw.status === 0)
          for (const r of (
            JSON.parse(tcRaw.stdout) as { rows: Record<string, string>[] }
          ).rows)
            tcKey.set(
              String(r[colInfo.columns.id] ?? ""),
              String(r[colInfo.columns.td_id] ?? ""),
            );
      }
      for (const t of normalized.tcs) {
        const key = tcKey.get(t.id);
        const row =
          (roles.id
            ? raw.rows.find((r) => String(r[roles.id!] ?? "") === t.id)
            : undefined) ??
          (roles.td_id && key
            ? raw.rows.find((r) => String(r[roles.td_id!] ?? "") === key)
            : undefined);
        if (!row) continue;
        // Empty cells stay: a negative case's deliberately blank field ("First
        // Name missing") must reach the walker as "", not vanish into a gap it fills.
        const values = Object.fromEntries(
          Object.entries(row)
            .filter(([k]) => k !== roles.id)
            .map(([k, v]) => [k, String(v ?? "")]),
        );
        tdFor.set(t.id, { tab: tdTabName, values });
      }
      const missingTd = normalized.tcs
        .filter((t) => !tdFor.has(t.id))
        .map((t) => t.id);
      ok(
        "test-data",
        `${tdFor.size} of ${normalized.tcs.length} TC(s) have a row on the "${tdTabName}" tab`,
      );
      if (missingTd.length)
        warnings.push(
          `no row on the "${tdTabName}" tab for ${missingTd.join(", ")} — their test data is the TC tab's only`,
        );
    }
  }

  // 7c. files the upload steps need — resolved to absolute paths in the
  // product's files folder (default test-data/files in the automation repo)
  const files = filesDirOf(product);
  const uploadsFor = new Map<string, UploadRef[]>();
  for (const t of normalized.tcs) {
    const vals = {
      ...((t as { extra?: Record<string, string> }).extra ?? {}),
      ...(tdFor.get(t.id)?.values ?? {}),
    };
    const ups = uploadsIn(vals, files.dir);
    if (ups.length) uploadsFor.set(t.id, ups);
  }
  const allUps = [...uploadsFor.values()].flat();
  if (allUps.length) {
    const missingFiles = [
      ...new Set(
        allUps.filter((u) => !u.generated && !u.path).map((u) => u.name),
      ),
    ];
    if (!files.dir)
      warnings.push(
        "test cases upload files but the product has no automation_repo or files_dir to find them in",
      );
    else if (missingFiles.length)
      warnings.push(
        `upload file(s) not in ${files.dir}: ${missingFiles.join(", ")} — those test cases are blocked on test data until the files are added`,
      );
    const outside = allUps.some(
      (u) => u.path && relative(process.cwd(), u.path).startsWith(".."),
    );
    if (outside)
      warnings.push(
        `the files folder ${files.dir} is outside this Kiro workspace — the browser tool only reads files inside the workspace: keep the files under it, or add "--allow-unrestricted-file-access" to the playwright server's args in Kiro's MCP settings`,
      );
    ok(
      "uploads",
      `${uploadsFor.size} TC(s) upload ${allUps.length} file(s); ${allUps.filter((u) => u.path).length} found in ${files.dir ?? "(no files folder)"}`,
    );
  }
  out.uploads = {
    dir: files.dir,
    exists: files.exists,
    tcs: [...uploadsFor.keys()],
  };

  // 8. chunks + briefs
  const chunks = chunk(normalized.tcs, Math.max(1, settings.chunk_size));
  const lines = norm.stdout.trim().split("\n");
  const head = lines[0]!; // {"columns":…,"tcs":[
  const tcLines = lines.slice(1, -1).map((l) => l.replace(/,$/, ""));
  const withTd = (id: string, line: string): string =>
    tdFor.has(id) || uploadsFor.has(id)
      ? JSON.stringify({
          ...JSON.parse(line),
          ...(tdFor.has(id) ? { test_data_tab: tdFor.get(id) } : {}),
          ...(uploadsFor.has(id) ? { uploads: uploadsFor.get(id) } : {}),
        })
      : line;
  const byId = new Map(
    normalized.tcs.map((t, i) => [t.id, withTd(t.id, tcLines[i]!)]),
  );
  const chunkInfo = chunks.map((ids, i) => {
    const n = i + 1;
    const dir = join(outDir, `chunk-${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "tcs.json"),
      `${head}\n${ids.map((t) => byId.get(t.id)).join(",\n")}\n]}\n`,
    );
    const briefMd = chunkBrief({
      key,
      n,
      total: chunks.length,
      ids: ids.map((t) => t.id),
      titles: ids.map((t) => `${t.id}: ${t.title ?? ""}`.trim()),
      outDir,
      dir,
      kb,
      kbBase,
      kbFormat: String((out.kb as any).format),
      settings,
      loginOut,
      mechanism: loginOut ? "A" : "none",
      verdicts,
      residue,
      reports,
      note: product.note ?? "",
      columns: colInfo.columns,
      credentialNames:
        (credentials as any).columns ?? (credentials as any).keys,
      loginKind: String((credentials as any).source),
      loginDesc: String((credentials as any).login ?? ""),
    });
    writeFileSync(join(dir, "brief.md"), briefMd);
    return {
      n,
      ids: ids.map((t) => t.id),
      tcs: join(dir, "tcs.json"),
      brief: join(dir, "brief.md"),
    };
  });
  (out.sheet as any).chunks = chunkInfo;
  out.files = {
    out: outDir,
    tcs: join(outDir, "tcs.json"),
    brief: join(outDir, "kb-brief.md"),
    observe: join(outDir, "observe.js"),
    login_fill: loginOut ? join(outDir, "login-fill.js") : null,
    verdicts,
    residue,
    reports,
  };
  out.ready = true;
  writeFileSync(join(outDir, "preflight.json"), JSON.stringify(out, null, 1));
  out.files = {
    ...(out.files as object),
    preflight: join(outDir, "preflight.json"),
  };
  console.log(JSON.stringify(out));
  process.exit(0);
} catch (e) {
  if (e instanceof PreflightError) {
    out.ready = false;
    out.failed = { check: e.check, detail: e.message };
    console.log(JSON.stringify(out));
    process.exit(1);
  }
  console.error(String((e as Error).stack ?? e));
  process.exit(1);
}

function chunkBrief(b: {
  key: string;
  n: number;
  total: number;
  ids: string[];
  titles: string[];
  outDir: string;
  dir: string;
  kb: string;
  kbBase: string;
  kbFormat: string;
  settings: Record<string, unknown>;
  loginOut: string;
  mechanism: string;
  verdicts: string;
  residue: string;
  reports: { md: string; csv: string };
  note: string;
  columns: Record<string, string>;
  credentialNames: unknown;
  loginKind: string;
  loginDesc: string;
}): string {
  const s = b.settings as {
    max_minutes_per_tc: number;
    mutation: boolean;
    emit_locators: boolean;
    call_budget: number;
  };
  return `# AI Lens explore — chunk ${b.n} of ${b.total} · product \`${b.key}\` · ${today()}

Read this file, then \`${b.dir}/tcs.json\` (your test cases, compact JSON) and
\`${b.outDir}/kb-brief.md\` (your KB read). Read \`${b.residue}\` if it has content.
**Read nothing else up front.** Never open a KB entry whole (use
\`node tools/kb-brief.ts --kb ${b.kb} --section <entry> "<heading>"\` or \`--locator "<label>"\`);
never read the report files — you only APPEND verdict lines (below).

## Scope — ${b.ids.length} test case(s)

${b.titles.map((t) => `- ${t}`).join("\n")}

Sheet columns used: ${Object.entries(b.columns)
    .map(([r, h]) => `${r} = "${h}"`)
    .join(", ")}.
Name columns by those headers when you report. \`extra\` holds the other columns
verbatim — that is this TC's test data; use it as given, never substitute.

## Knowledge base

- repo: \`${b.kb}\` (layout: ${b.kbFormat}) — clean and current at start
- \`KB_BASE\` = \`${b.kbBase}\` — your \`kb-lint --since\` baseline
- Lint before every KB commit: \`node tools/kb-lint.ts ${b.kb} --since ${b.kbBase}\`
- Commit by explicit path; **do not push** — the caller pushes after verifying.
${b.note ? `- product note: ${b.note}\n` : ""}
## Login — mechanism ${b.mechanism}

${
  b.loginOut
    ? `The caller registered the login page script AND the observation library on the
browser context before starting you. Slot map (NAMES only):

\`\`\`
${b.loginOut}
\`\`\`

${
  b.loginKind === "none"
    ? `**This app has no login.** Open it by opening a **new tab** at
\`data:text/html,ai-lens#aiLensGo=<slot>\` — it hops to the app's URL; nothing is filled.`
    : `Sign in = clear cookies, then open a **new tab** at
\`data:text/html,ai-lens#aiLensGo=<slot>\` — it hops to that slot's login page
and signs in${
        b.loginKind === "plan"
          ? `, step by step (${b.loginDesc}): wait for each step to submit — a
code step that loads on its own page is filled there too`
          : ""
      }.`
}${
  /blank on purpose/.test(b.loginOut)
    ? ` A slot marked **"<column> blank on purpose"** is the sheet's own
negative data: it fills the other field, leaves that one EMPTY and submits — it
performs the TC's fill-and-submit steps. Observe the result it lands on (the
validation message) and adjudicate it; the blank is the TC's test data, never
missing data.`
    : ""
} You never need the URL or a credential. If the fields stay empty
after one retry in a fresh tab, or \`window.__aiLens\` is undefined: that is an
AI Lens configuration failure — verdict the affected TCs \`not-run\` (cause
\`config\`) and say so. Never type a credential, never read the sheet's
credential/URL cells, never read \`login-fill.js\`.`
    : `No login mechanism was registered (no credential source). A TC that needs a
sign-in is \`not-run\` (cause \`credentials\`).`
}

## Settings for this run

- per-TC timebox: **${s.max_minutes_per_tc} min** (stamp \`date +%s\` at each TC boundary)
- per-TC browser-call budget: **${s.call_budget} calls** — count them; at the budget, close the TC out
  with what is verified (\`blocked\`/\`timebox\` if steps remain)
- mutation: **${s.mutation ? "permitted — walk Submit/Save when a step says so; report every record created" : "NOT permitted — stop at the submit boundary (blocked: verification requires submission)"}**
- locator capture: **${s.emit_locators ? "on — one uniq() check per element you touch, inside the budget" : "off"}**

## Your output — one JSON line per TC, appended the moment it has a verdict

Append to \`${b.verdicts}\` (append only; never read or rewrite it):

\`\`\`
{"id":"<TC id>","verdict":"correct|incorrect|blocked|not-run","cause":"<see agent rules; empty for correct/incorrect>","reason":"<one line, step-cited>","remarks":"<details only when the one line is not enough; '\\n' for new lines>","ai_lens_data":"<'filled: …' lines, else empty>","steps":<n>,"looks":<observations>}
\`\`\`

The caller renders the CSV and markdown reports from these lines — you write
no report file. A TC with no line when you finish is \`not-run\` / \`agent-error\`.

## Finish

Every in-scope TC has a line, the KB delta is committed (or "no change"),
and your final message is the per-TC table + KB commit id + the timing and
observation lines. Nothing runs after you stop.
`;
}
