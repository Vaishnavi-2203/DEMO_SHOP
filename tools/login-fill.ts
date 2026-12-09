#!/usr/bin/env node
/**
 * login-fill.ts — generate the PRIVATE LOGIN init script for the explorer.
 *
 * WHY THIS EXISTS
 * ---------------
 * An MCP-driven walk used to log in by typing the password through a browser
 * tool parameter, which put the value in the agent's transcript — and the
 * permission classifier refuses any shell output that would carry a raw
 * credential, so walks died at login. Storage-state replay (mint-session.ts)
 * is the cleanest fix but some products reject replayed sessions. This is the
 * path that works everywhere:
 *
 *   1. THIS script reads the credentials in its own process and writes a small
 *      page script (the "login-fill" file) with the values embedded. The file
 *      is the credential source for the run — same trust class as an env file:
 *      scratchpad only, never a repo, never a report.
 *   2. The orchestrator registers that file on the MCP browser context ONCE
 *      via Playwright's `context.addInitScript({ path })` — Playwright reads the
 *      file inside the server process; the agent never sees its content.
 *   3. Any tab that navigates to the login page WITH `#aiLensLogin=<slot>` in
 *      the URL gets filled + submitted by the page script itself. Without the
 *      fragment (a session-death redirect) nothing happens, so the walker's
 *      session-death accounting stays honest.
 *
 * Nothing this script prints is a value: only slot letters, TC ids, role
 * labels and column names.
 *
 * USAGE
 *   # from a test-data sheet in ANY layout: one slot per unique credential set
 *   node login-fill.ts --sheet <TestData.xlsx|.csv|.json> [--tab <name>] --tc <ID1,ID2,...> \
 *        [--role <name,name|all>]                       # which credential sets (default: all)
 *        [--id-col <header>] [--header-row N] [--map <json|file>] \
 *        [--user-col <header> --pass-col <header> [--extra-cols <h1,h2>]] \
 *        [--url-col <header>]                           # login URL column (default: detected)
 *        [--checker-user-col <header> --checker-pass-col <header>] \
 *        [--env <file> --fallback-user-key K --fallback-pass-key K] \
 *        --out <scratchpad>/login-fill.js [--start-slot A]
 *
 *   Columns are DETECTED by the bundled parser: the TC-id column, and every
 *   credential set — a password column paired with the user column sharing its
 *   prefix ("Approver Password" + "Approver Username"), plus same-prefix
 *   company / tenant / org columns as extra login fields. A set's role label is
 *   that prefix ("Approver"; "default" when there is none). --*-col flags
 *   override detection. The sheet is AUTHORITATIVE: --env alongside --sheet
 *   only fills a TC whose first set has empty cells (one shared fallback pair).
 *
 *   # from the product's `login` block (auth.ts): ANY sign-in shape —
 *   # phone + one-time code, email + code, several steps, an authenticator
 *   # (TOTP) code computed at sign-in time, or no login at all (mode "none")
 *   node login-fill.ts --plan '<login block JSON | file>' [--sheet <TD> --tab <name> --tc <ids>] \
 *        [--env <file> [--url-key APP_URL]] --out <scratchpad>/login-fill.js
 *   One slot per distinct resolved plan; sheet: sources read each TC's row,
 *   env:/totp: sources the env file. The page script fills step after step,
 *   carries on when a step loads on its own page (for 2 minutes), splits a code
 *   across one-character boxes, and, with no login, only opens the app.
 *
 *   # from an env file (NAMES of the keys; values stay in the file)
 *   node login-fill.ts --env <file> --slot A=APP_USER1_USERNAME:APP_USER1_PASSWORD \
 *        [--slot B=APP_USER2_USERNAME:APP_USER2_PASSWORD] [--url-key APP_URL] \
 *        --out <scratchpad>/login-fill.js
 *
 *   THE LOGIN URL TRAVELS WITH THE CREDENTIALS. Each slot's URL (the sheet's
 *   URL column, or --url-key in env mode) is embedded in the script, so the
 *   agent never needs the URL itself: navigating a NEW tab to
 *     data:text/html,ai-lens#aiLensGo=<slot>
 *   hops to that slot's login page and signs in. Without a URL for a slot,
 *   navigate to the login page yourself with #aiLensLogin=<slot> appended.
 *   With no id column, TC ids are the parser's ROW-<sheet row> ids.
 *
 *   Login-page shape (all optional — with no selectors the page script finds
 *   the visible password field and the text/email input before it):
 *        [--login-path /login] [--user-sel '#UserId'] [--pass-sel '#Password']
 *        [--extra-sel '#CompanyId,#Tenant']   # one selector per extra login field
 *   With no --login-path the script arms on any path — still only when the
 *   #aiLensLogin fragment is present. A login form an SPA renders late is
 *   waited for (~15 s).
 *
 *   [--max-login-attempts 3]  consecutive failed logins per slot before the page
 *        script stops filling. Rapid retries lock test accounts: a walk once
 *        tried one login 12 times. A login counts as working when the next page
 *        leaves --login-path (or, without one, shows no password field). A
 *        refused attempt titles the page "AI Lens: login refused …" and shows
 *        the same text on it.
 *
 *   The values are stored encoded in the generated file, so a recursive search
 *   that happens to match it shows no credential.
 *
 *   Slots are letters A..Z. When a run must ADD slots to a browser context that
 *   already has a login-fill registered, use --start-slot past the letters in
 *   use: registrations cannot be removed, and a letter two scripts define
 *   uses the NEWER script's credentials (only one copy fills a slot).
 *
 *   --parser <path>  path to the bundled parse-sheet.ts (default: sibling
 *                    parse-sheet.ts)
 *
 * REGISTER + VERIFY (the orchestrator does this — see the explore runbook):
 *   browser_run_code_unsafe with
 *     async (page) => {
 *       const ctx = page.context();
 *       await ctx.addInitScript({ path: '<out file>' });
 *       const p = await ctx.newPage();
 *       await p.goto('data:text/html,ai-lens#aiLensGo=A');   // hops to slot A's login page
 *       await p.waitForURL((u) => !u.toString().startsWith('data:'), { timeout: 15000 });
 *       try { await p.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 20000 }); } catch {}
 *       return p.url().split('?')[0].replace(/^https?:\/\/[^/]+/, '');
 *     }
 *   (The run_code sandbox has no require/import/URL — keep snippets to page/ctx calls.)
 *   The registration lives only as long as the MCP server process: re-run this
 *   check immediately before EVERY chunk you spawn.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { CredentialSet } from "./types.ts";
import { FIELD_SELECTORS, PAGE_TOTP_JS, parseSource, resolvePlan, validateLogin } from "./auth.ts";
import type { LoginConfig, ResolvedStage } from "./auth.ts";

const argv = process.argv.slice(2);
const val = <D extends string | null>(name: string, dflt: D = null as D): string | D => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")
    ? argv[i + 1]
    : dflt;
};
const vals = (name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++)
    if (argv[i] === name && argv[i + 1]) out.push(argv[i + 1]);
  return out;
};
const list = (s: string | null | undefined): string[] =>
  (s || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const die: (msg: string) => never = (msg) => {
  console.error(`login-fill: ${msg}`);
  process.exit(2);
};

const out = val("--out");
if (!out) die("--out <file> is required");
const sheet = val("--sheet");
const envFile = val("--env");
// --sheet + --env together is allowed: the sheet stays authoritative; the env
// file only fills a TC whose cells are empty, via the fallback keys below.
const fbUserKey = val("--fallback-user-key");
const fbPassKey = val("--fallback-pass-key");
// --plan: the product's `login` block (auth.ts) — stages of fields and the
// NAMES of their value sources. Replaces user/password detection.
const planArg = val("--plan");
const plan: LoginConfig | null = planArg ? (JSON.parse(existsSync(planArg) ? readFileSync(planArg, "utf8") : planArg) as LoginConfig) : null;
if (plan) {
  const problems = validateLogin(plan);
  if (problems.length) die(`--plan: ${problems.join("; ")}`);
}
// A plan with a literal URL (a no-login app) needs neither a sheet nor an env file.
if (!plan && !sheet && !envFile) die("need --sheet <file> or --env <file>");
if (!plan && sheet && envFile && !(fbUserKey && fbPassKey))
  die("with --sheet + --env, pass --fallback-user-key and --fallback-pass-key");

const parseEnv = (file: string): Record<string, string> => {
  if (!existsSync(file)) die(`env file not found: ${file}`);
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(
      /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/,
    );
    if (!m) continue;
    let v = m[2]!;
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    )
      v = v.slice(1, -1);
    env[m[1]!] = v;
  }
  return env;
};

const loginPath = (val("--login-path") ?? "").toLowerCase();
const userSel = val("--user-sel") ?? "";
const passSel = val("--pass-sel") ?? "";
const extraSels = list(val("--extra-sel"));
const maxAttempts = Number(val("--max-login-attempts") ?? "3");
if (!Number.isInteger(maxAttempts) || maxAttempts < 1)
  die("--max-login-attempts must be a whole number of 1 or more");
const startSlot = (val("--start-slot") ?? "A").toUpperCase();
if (!/^[A-Z]$/.test(startSlot)) die("--start-slot must be a single letter A-Z");

const here = dirname(fileURLToPath(import.meta.url));
const parserPath =
  val("--parser") ||
  [
    join(here, "parse-sheet.ts"),
  ].find((p) => existsSync(p));

// ---- collect credential sets (values stay in this process) ----------------
// creds: Map<slotLetter, {u, p, x}>; mapping: array of {tc, role, slot}
/** One slot's credential values. They never leave this process. */
interface Slot {
  u: string;
  p: string;
  x: string[];
  url: string;
  /** --plan: resolved stages (values or TOTP secrets); [] = no login */
  s?: ResolvedStage[];
}

const creds = new Map<string, Slot>();
const mapping: { tc: string; role: string; slot: string }[] = [];
const extraCols = new Set<string>(); // extra login-field column NAMES in use
let nextCode = startSlot.charCodeAt(0);
const slotIndex = new Map<string, string>(); // JSON [url, u, p, ...x] -> slot
const slotFor = (u: string, p: string, x: string[] = [], url = ""): string => {
  const key = JSON.stringify([url, u, p, ...x]);
  if (slotIndex.has(key)) return slotIndex.get(key)!;
  if (nextCode > "Z".charCodeAt(0)) die("ran out of slot letters (A-Z)");
  const slot = String.fromCharCode(nextCode++);
  slotIndex.set(key, slot);
  creds.set(slot, { u, p, x, url });
  return slot;
};

const planSlotIndex = new Map<string, string>();
/** One slot per distinct resolved plan; failures name the SOURCE, never a value. */
function planSlots(tcs: string[], rowFor: (tc: string) => Record<string, string> | undefined, urlOf: (row: Record<string, string>) => string, env: Record<string, string>): void {
  const needsRow = (plan!.stages ?? []).some((st) => Object.values(st.fields).some((src) => parseSource(src).kind === "sheet")) || (plan!.url ? parseSource(plan!.url).kind === "sheet" : false);
  for (const tc of tcs) {
    const row = tc === "-" ? undefined : rowFor(tc);
    if (needsRow && !row) {
      mapping.push({ tc, role: "-", slot: "NO TD ROW" });
      continue;
    }
    try {
      const r = resolvePlan(plan!, row ?? null, env, urlOf(row ?? {}));
      const key = JSON.stringify(r);
      let slot = planSlotIndex.get(key);
      if (!slot) {
        if (nextCode > "Z".charCodeAt(0)) die("ran out of slot letters (A-Z)");
        slot = String.fromCharCode(nextCode++);
        planSlotIndex.set(key, slot);
        creds.set(slot, { u: "", p: "", x: [], url: r.url, s: r.stages });
      }
      mapping.push({ tc, role: plan!.mode === "none" ? "no login" : `login plan (${r.stages.length} step${r.stages.length === 1 ? "" : "s"})`, slot });
    } catch (e) {
      mapping.push({ tc, role: "login plan", slot: `MISSING (${(e as Error).message})` });
    }
  }
}
let urlSource: string | null = null; // a column or key NAME, for the printout

if (sheet) {
  if (!parserPath)
    die("bundled parser not found — pass --parser <path to parse-sheet.ts>");
  const tcs = list(val("--tc"));
  if (!tcs.length) die("--tc <ID1,ID2,...> is required with --sheet");
  const fbEnv = envFile ? parseEnv(envFile) : {};
  const args = [parserPath, sheet];
  const tab = val("--tab");
  if (tab) args.push(tab);
  const headerRow = val("--header-row");
  if (headerRow) args.push("--header-row", headerRow);
  const mapSpec = val("--map");
  if (mapSpec) args.push("--map", mapSpec);
  let parsed: any;
  try {
    parsed = JSON.parse(
      execFileSync(process.execPath, args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch (e) {
    die(
      `could not parse the workbook via ${parserPath}: ${String((e as { stderr?: unknown; message?: unknown }).stderr || (e as Error).message).split("\n")[0]}`,
    );
  }
  const rows = parsed.rows || [];
  const headers = parsed.headers || [];
  const rowNumbers = parsed.row_numbers || [];
  const idCol =
    val("--id-col") ||
    parsed.roles?.id ||
    headers.find((h: string) => /^test ?case ?id$/i.test(String(h).trim()));
  if (idCol && !headers.includes(idCol))
    die(`no column "${idCol}" in the sheet (columns: ${headers.join(" | ")})`);
  if (!idCol && !tcs.every((t: string) => /^ROW-\d+$/i.test(t)))
    die(
      `no test-case id column found in the sheet — pass --id-col <header>, or ROW-<n> ids (columns: ${headers.join(" | ")})`,
    );
  // first row of the TC (case-insensitive id; ROW-<n> = sheet row n)
  const rowFor = (tc: string): Record<string, string> | undefined => {
    if (!idCol) {
      const i = rowNumbers.indexOf(Number(tc.replace(/^ROW-/i, "")));
      return i >= 0 ? rows[i] : undefined;
    }
    return rows.find(
      (r: Record<string, string>) =>
        String(r[idCol] ?? "").trim().toLowerCase() === tc.toLowerCase(),
    );
  };
  const urlCol = val("--url-col") || parsed.roles?.url || parsed.url_columns?.[0] || null;
  if (urlCol && !headers.includes(urlCol)) die(`no URL column "${urlCol}" in the sheet`);
  const urlKey = val("--url-key");
  const envUrl = (urlKey && fbEnv[urlKey]) || "";
  urlSource = urlCol ? `sheet column "${urlCol}"` : envUrl ? `env key ${urlKey}` : null;
  const urlOf = (row: Record<string, string>): string =>
    (urlCol && String(row[urlCol] ?? "").trim()) || envUrl;

  if (plan) planSlots(tcs, rowFor, urlOf, fbEnv);
  else {
  // Which credential sets to fill: explicit columns > --role > every detected set.
  /**
   * A set this tool can actually sign in with: both halves present. The
   * explicit --user-col branch supplies both, and the detected branch filters
   * for both, so the narrowing below is a statement of fact, not a cast.
   */
  type LoginSet = CredentialSet & { user: string; password: string };
  let sets: LoginSet[];
  if (val("--user-col") || val("--pass-col")) {
    if (!(val("--user-col") && val("--pass-col")))
      die("pass --user-col and --pass-col together");
    sets = [
      {
        role: "maker",
        user: val("--user-col")!,
        password: val("--pass-col")!,
        extra: list(val("--extra-cols")),
      },
    ];
    if (val("--checker-user-col") && val("--checker-pass-col"))
      sets.push({
        role: "checker",
        user: val("--checker-user-col")!,
        password: val("--checker-pass-col")!,
        extra: [],
      });
  } else {
    const detected: LoginSet[] = (parsed.credential_sets || []).filter(
      (c: CredentialSet): c is LoginSet => Boolean(c.user && c.password),
    );
    const want = list(val("--role") ?? "all").map((r) => r.toLowerCase());
    if (want.includes("all")) sets = detected;
    else {
      sets = detected.filter((c) => want.includes(c.role.toLowerCase()));
      const missing = want.filter(
        (w) => !detected.some((c) => c.role.toLowerCase() === w),
      );
      if (missing.length)
        die(
          `no credential set for role(s) ${missing.join(", ")} — detected: ${detected.map((c) => c.role).join(", ") || "none"}`,
        );
    }
    if (!sets.length && !envFile)
      die(
        "no user/password column pair detected in the sheet — pass --user-col/--pass-col, or use --env with --slot",
      );
  }
  for (const set of sets)
    for (const c of [set.user, set.password, ...set.extra] as string[])
      if (!headers.includes(c))
        die(`credential column "${c}" is not in the sheet`);

  for (const tc of tcs) {
    const row = rowFor(tc);
    if (!row) {
      mapping.push({ tc, role: "-", slot: "NO TD ROW" });
      continue;
    }
    const fallback = (): string | null =>
      envFile && fbUserKey && fbPassKey && fbEnv[fbUserKey] && fbEnv[fbPassKey]
        ? slotFor(fbEnv[fbUserKey], fbEnv[fbPassKey], [], urlOf(row))
        : null;
    if (!sets.length) {
      const slot = fallback();
      mapping.push({
        tc,
        role: "default (env fallback)",
        slot: slot ?? "MISSING (no credential columns, env keys empty)",
      });
      continue;
    }
    sets.forEach((set: LoginSet, i: number) => {
      const u = String(row[set.user] ?? "").trim();
      const p = String(row[set.password] ?? "").trim();
      const x = set.extra.map((c: string) => String(row[c] ?? "").trim());
      if (u && p) {
        mapping.push({ tc, role: set.role, slot: slotFor(u, p, x, urlOf(row)) });
        set.extra.forEach((c: string, k: number) => x[k] && extraCols.add(c));
      }
      // One cell filled, the other blank: the sheet leaves that field empty on
      // purpose ("Username is required"). The slot fills what the sheet gives
      // and leaves the other field EMPTY — never the env fallback, which would
      // swap in a working account and turn a negative test into a sign-in
      // (a substitution; measured on a Kiro eval 2026-11-20).
      else if (u || p) {
        mapping.push({
          tc,
          role: `${set.role} (${u ? set.password : set.user} blank on purpose)`,
          slot: slotFor(u, p, x, urlOf(row)),
        });
        set.extra.forEach((c: string, k: number) => x[k] && extraCols.add(c));
      }
      else if (i === 0 && fallback())
        mapping.push({
          tc,
          role: `${set.role} (env fallback)`,
          slot: fallback()!,
        });
      else if (i === 0)
        mapping.push({
          tc,
          role: set.role,
          slot: "MISSING (empty user/password cell, no env fallback)",
        });
      // a set with both cells empty for this TC is simply not used by it
    });
  }
  }
} else if (plan) {
  const env = envFile ? parseEnv(envFile) : {};
  const envUrlKey = val("--url-key");
  if (envUrlKey) urlSource = `env key ${envUrlKey}`;
  planSlots(["-"], () => undefined, () => (envUrlKey ? env[envUrlKey] ?? "" : ""), env);
} else {
  const env = parseEnv(envFile!);
  const envUrlKey = val("--url-key");
  if (envUrlKey && !env[envUrlKey]) die(`env key ${envUrlKey} is empty or absent`);
  if (envUrlKey) urlSource = `env key ${envUrlKey}`;
  const slotSpecs = vals("--slot");
  if (!slotSpecs.length)
    die("--slot <LETTER>=<USER_KEY>:<PASS_KEY> is required with --env");
  for (const spec of slotSpecs) {
    const m = spec.match(
      /^([A-Za-z])=([A-Za-z_][A-Za-z0-9_]*):([A-Za-z_][A-Za-z0-9_]*)$/,
    );
    if (!m) die(`bad --slot spec "${spec}" (want LETTER=USER_KEY:PASS_KEY)`);
    const slot = m[1].toUpperCase();
    const u = env[m[2]],
      p = env[m[3]];
    if (!u || !p) {
      mapping.push({
        tc: "-",
        role: `${m[2]}/${m[3]}`,
        slot: `${slot}: MISSING (key empty or absent)`,
      });
      continue;
    }
    creds.set(slot, { u, p, x: [], url: envUrlKey ? env[envUrlKey] : "" });
    mapping.push({ tc: "-", role: `${m[2]} (env)`, slot });
  }
}

if (!creds.size) die("no complete credential set found — nothing written");

// ---- emit the page script ---------------------------------------------------
// Encoded, not encrypted: the key sits beside the data. It keeps the values
// out of any text a search or a stray read prints, nothing more.
const key = randomBytes(16);
const data = Buffer.from(JSON.stringify(Object.fromEntries(creds)), "utf8");
for (let i = 0; i < data.length; i++) data[i] ^= key[i % key.length];
const script = `// login-fill.js — generated ${new Date().toISOString().slice(0, 10)} by login-fill.ts.
// HOLDS CREDENTIAL VALUES: scratchpad only — never a repo, a report, or a chat.
// Fires ONLY when the navigation carries an explicit #aiLensLogin=<slot>
// fragment${loginPath ? ` on a page whose path contains "${loginPath}"` : ""}. A session-death
// redirect (no fragment) does NOT auto-login, so death accounting stays honest.
(() => {
  // Runs are headless. Some apps hide their login form from a "HeadlessChrome"
  // user agent, so present the ordinary Chrome one to page scripts.
  try {
    const ua = navigator.userAgent.replace(/HeadlessChrome/g, 'Chrome');
    if (ua !== navigator.userAgent) {
      Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => ua, configurable: true });
      Object.defineProperty(Navigator.prototype, 'appVersion', { get: () => ua.slice(ua.indexOf('/') + 1), configurable: true });
    }
  } catch (e) { /* never break the page */ }
  const bytes = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const CREDS = (() => {
    const k = bytes(${JSON.stringify(key.toString("base64"))});
    const d = bytes(${JSON.stringify(data.toString("base64"))});
    for (let i = 0; i < d.length; i++) d[i] ^= k[i % k.length];
    return JSON.parse(new TextDecoder().decode(d));
  })();
  // A context can hold several registrations of this script — one per
  // chunk, or a newer one with other or updated slots. The LAST
  // registration that defines a slot uses it; earlier copies leave it
  // alone. (A first-copy-wins flag let a copy without the slot block the
  // one that had it.)
  const ME = {};
  const OWNERS = (window.__aiLensLoginOwners = window.__aiLensLoginOwners || {});
  for (const s of Object.keys(CREDS)) OWNERS[s] = ME;
  // Consecutive failed logins per slot, kept for the browser session.
  const MAX = ${maxAttempts};
  const TRIES = 'aiLensLoginTries:';
  const PENDING = 'aiLensLoginPending';
  const store = (() => { try { return window.localStorage; } catch (e) { return null; } })();
  const refuse = (slot) => {
    const msg = 'AI Lens: login refused for slot ' + slot + ' after ' + MAX +
      ' failed attempts in a row, to avoid locking the account. Stop this test case: blocked, cause session.';
    document.title = msg;
    const b = document.createElement('div');
    b.id = 'aiLensLoginRefused';
    b.setAttribute('role', 'alert');
    b.textContent = msg;
    (document.body || document.documentElement).prepend(b);
  };
  const succeeded = () => {
    const s = store && store.getItem(PENDING);
    if (s) { store.removeItem(TRIES + s); store.removeItem(PENDING); }
  };
  const LOGIN_PATH = ${JSON.stringify(loginPath)};
  const USER_SEL = ${JSON.stringify(userSel)};
  const PASS_SEL = ${JSON.stringify(passSel)};
  const EXTRA_SEL = ${JSON.stringify(extraSels)};
  const visible = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const findPass = () =>
    (PASS_SEL && document.querySelector(PASS_SEL)) ||
    [...document.querySelectorAll('input[type="password"]')].find(visible) || null;
  const findUser = (pass) => {
    if (USER_SEL) return document.querySelector(USER_SEL);
    const scope = (pass && (pass.form || pass.closest('form'))) || document;
    const inputs = [...scope.querySelectorAll('input')].filter(
      (i) => visible(i) && /^(text|email|tel|)$/i.test(i.getAttribute('type') || ''),
    );
    if (!pass) return inputs[0] || null;
    const before = inputs.filter((i) => i.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before[before.length - 1] || inputs[0] || null;
  };
  // the native setter keeps React/Angular controlled inputs in sync
  const set = (el, v) => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
    if (setter) setter.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let done = false;
  // ---- --plan: stages of fields (phone + OTP, email + code, multi-step) ----
  const SEL = ${JSON.stringify(FIELD_SELECTORS)};
  ${PAGE_TOTP_JS}
  const PLAN = 'aiLensLoginPlan';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const readPlan = () => { try { return JSON.parse((store && store.getItem(PLAN)) || 'null'); } catch (e) { return null; } };
  const findKey = (k) => {
    if (/^[#.[]/.test(k) || k.startsWith('css:')) {
      const el = document.querySelector(k.replace(/^css:/, ''));
      return el && visible(el) ? el : null;
    }
    if (k === 'user') { const u = findUser(findPass()); if (u && visible(u)) return u; }
    for (const s of SEL[k] || []) {
      const el = [...document.querySelectorAll(s)].find((e) => visible(e) && !e.disabled && e.type !== 'hidden');
      if (el) return el;
    }
    return null;
  };
  // one-character boxes: a code split across 4-8 inputs
  const otpBoxes = () => {
    const b = [...document.querySelectorAll('input[maxlength="1"]')].filter(visible);
    return b.length >= 4 && b.length <= 8 ? b : null;
  };
  const runStage = async (slot, c, i) => {
    const st = c.s[i];
    const targets = [];
    for (const f of st.fields) {
      const el = findKey(f.key) || (f.key === 'otp' ? otpBoxes() : null);
      if (!el) return false; // this step has not rendered yet
      targets.push([f, el]);
    }
    for (const [f, el] of targets) {
      const v = f.totp ? await __aiLensTotp(f.totp) : f.v;
      if (Array.isArray(el)) el.forEach((b, j) => set(b, v[j] || ''));
      else set(el, v);
    }
    if (store) store.setItem(PLAN, JSON.stringify({ slot, i: i + 1, t: Date.now() }));
    const re = st.submit ? new RegExp(st.submit, 'i') : /log\s*in|sign\s*in|submit|continue|next|verify|confirm|send|get\s*(otp|code)|proceed/i;
    const btn = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].find(
      (b) => visible(b) && !b.disabled && re.test((b.textContent || b.value || b.getAttribute('aria-label') || '').trim()),
    );
    if (btn) btn.click();
    else {
      const first = Array.isArray(targets[0][1]) ? targets[0][1][0] : targets[0][1];
      const form = first.form || first.closest('form');
      if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); }
    }
    return true;
  };
  let planBusy = false;
  const planAttempt = (slot, c, i0) => {
    if (planBusy) return;
    planBusy = true;
    done = true;
    (async () => {
      if (i0 === 0) {
        const tries = Number((store && store.getItem(TRIES + slot)) || 0);
        if (tries >= MAX) { refuse(slot); return; }
        if (store) store.setItem(TRIES + slot, String(tries + 1));
      }
      for (let i = i0; i < c.s.length; i++) {
        let ok = false;
        for (let n = 0; n < 100 && !ok; n++) { ok = await runStage(slot, c, i); if (!ok) await sleep(300); }
        if (!ok) return; // a later page load continues from the stored step
        await sleep(800);
      }
      setTimeout(() => {
        const last = c.s[c.s.length - 1];
        const still = last && last.fields.some((f) => findKey(f.key));
        if (!still && store) { store.removeItem(TRIES + slot); store.removeItem(PLAN); }
      }, 3000);
    })().catch(() => {});
  };
  // a multi-step login that moved to another page carries on — for 2 minutes
  const continuing = () => {
    const p = readPlan();
    if (!p || Date.now() - p.t > 120000) return null;
    const c = CREDS[p.slot];
    if (!c || !c.s || p.i >= c.s.length || OWNERS[p.slot] !== ME) return null;
    return { slot: p.slot, c, i: p.i };
  };
  // data:text/html,ai-lens#aiLensGo=<slot> -> that slot's login page
  const go = location.protocol === 'data:' && location.hash.match(/aiLensGo=([A-Z])/i);
  if (go) {
    const slot = go[1].toUpperCase();
    const c = CREDS[slot];
    // after every registered copy has claimed its slots
    setTimeout(() => {
      if (c && c.url && OWNERS[slot] === ME) location.replace(c.url.split('#')[0] + '#aiLensLogin=' + slot);
    }, 0);
    return;
  }
  const attempt = () => {
    if (done) return true;
    try {
      const hashSlot = (location.hash.match(/aiLensLogin=([A-Z])/i) || [])[1];
      const cont = continuing();
      if (cont && (!hashSlot || hashSlot.toUpperCase() === cont.slot)) { planAttempt(cont.slot, cont.c, cont.i); return true; }
      if (hashSlot) {
        const ps = hashSlot.toUpperCase();
        const pc = CREDS[ps];
        if (pc && pc.s && OWNERS[ps] === ME) {
          if (!pc.s.length) { done = true; return true; } // no login: the page is the app
          if (store) store.removeItem(PLAN);
          planAttempt(ps, pc, 0);
          return true;
        }
      }
      if (LOGIN_PATH && !location.pathname.toLowerCase().includes(LOGIN_PATH)) {
        succeeded(); // off the login page after an attempt: that login worked
        return true;
      }
      const m = location.hash.match(/aiLensLogin=([A-Z])/i);
      if (!m) {
        // No login path to leave: a page with no password field once it has
        // rendered means the last login worked.
        if (!LOGIN_PATH) {
          const check = () => { try { if (!findPass()) succeeded(); } catch (e) {} };
          check();
          setTimeout(check, 3000);
        }
        return true;
      }
      const slot = m[1].toUpperCase();
      const c = CREDS[slot];
      if (!c || OWNERS[slot] !== ME) return true;
      const p = findPass();
      const u = findUser(p);
      if (!u || !p) return false; // not rendered yet — retry
      const tries = Number((store && store.getItem(TRIES + slot)) || 0);
      if (tries >= MAX) { refuse(slot); done = true; return true; }
      if (store) { store.setItem(TRIES + slot, String(tries + 1)); store.setItem(PENDING, slot); }
      (c.x || []).forEach((v, i) => {
        const el = EXTRA_SEL[i] && document.querySelector(EXTRA_SEL[i]);
        if (el && v) set(el, v);
      });
      set(u, c.u);
      set(p, c.p);
      done = true;
      const form = p.form || p.closest('form');
      if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); }
      else {
        const btn = [...document.querySelectorAll('button, input[type="submit"]')].find(
          (b) => visible(b) && /log\\s*in|sign\\s*in|submit|continue|next/i.test(b.textContent || b.value || ''),
        );
        if (btn) btn.click();
      }
      return true;
    } catch (e) { return true; /* never break the page */ }
  };
  const start = () => {
    if (attempt()) return;
    let n = 0;
    const t = setInterval(() => { if (attempt() || ++n > 50) clearInterval(t); }, 300);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
`;
writeFileSync(resolve(out), script, { mode: 0o600 });

// ---- report: slots and mapping only, never a value ---------------------------
console.log(
  `wrote ${resolve(out)} — ${creds.size} credential slot(s): ${[...creds.keys()].join(", ")}`,
);
const withUrl = [...creds].filter(([, c]) => c.url).map(([k]) => k);
console.log(
  withUrl.length
    ? `login URL: embedded from ${urlSource} for slot(s) ${withUrl.join(", ")} — sign in by opening a NEW tab at data:text/html,ai-lens#aiLensGo=<slot>`
    : "login URL: none in the sheet — open the login page yourself with #aiLensLogin=<slot> appended",
);
console.log(
  `login page: ${loginPath ? `path contains "${loginPath}"` : "any path (fragment-gated)"}, fields ${userSel || "auto"} / ${passSel || "auto"}${extraSels.length ? ` + extra ${extraSels.join(", ")}` : ""}`,
);
for (const m of mapping)
  console.log(`  ${m.tc.padEnd(20)} ${m.role.padEnd(16)} -> slot ${m.slot}`);
if (extraCols.size && extraSels.length < extraCols.size)
  console.log(
    `NOTE: the sheet supplies extra login field(s) ${[...extraCols].join(", ")} — pass --extra-sel with one selector per field (in that order) if the login page asks for them.`,
  );
console.log(
  "register it on the browser context (see header) and verify ONE login before spawning any walker.",
);
