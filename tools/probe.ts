#!/usr/bin/env node
/**
 * probe.ts — credential-safe live-DOM probe driven by a small JSON spec.
 *
 * WHY THIS EXISTS
 * ---------------
 * `live-probe-template.ts` is copy-and-adapt: the writer copied 12 KB of
 * TypeScript, grew it to 25 KB while adapting it, and — measured on a real
 * run (2026-11-13) — read it back four times, each read re-sent on every
 * later model request. The adaptation was never the login or the browser
 * plumbing; it was a dozen lines of "go here, click this, is that selector
 * unique". This tool keeps the plumbing and takes those lines as JSON, so
 * the agent writes ~1 KB and reads back ~1 KB. The template stays for flows
 * the spec cannot express.
 *
 * The spec carries NO credential value: it names where the login lives (a
 * test-data sheet + TC + role, or an env file + key NAMES), and the values
 * are read and used inside this process only. Nothing printed is a value.
 *
 * USAGE
 *   node probe.ts <spec.json>            run; prints one JSON result
 *   node probe.ts <spec.json> --check    resolve the login + find Playwright,
 *                                        print {ready, missing}; no browser
 *
 * SPEC
 *   {
 *     "credentials": { "sheet": { "file", "tab"?, "tc", "role"?, "map"? } }
 *                 | { "env": { "file", "url_key", "user_key", "pass_key" } }
 *                 | { "plan": <login block, auth.ts>, "sheet"?: {…}, "env"?: { "file", "url_key"? } },
 *                   (a plan signs in in stages — phone + OTP, email + code, TOTP —
 *                    or not at all, mode "none"; its sources are read from the
 *                    sheet row and the env file, by NAME)
 *     "login": { "user", "pass", "submit", "extra": [] } | null  (null = auto-detect the form, up to 3 stages),
 *     "playwright": "<path to the playwright package>"?  (default: ~/.ai-lens/walker/node_modules/playwright),
 *     "url": "<override entry URL>"?  (normally the sheet/env URL — never needed),
 *     "start": "/path/after/login"?,
 *     "actions": [ {"goto": "/path"}, {"click": "<sel>"}, {"fill": ["<sel>", "<value>"]},
 *                  {"type": ["<sel>", "<value>"]}, {"select": ["<sel>", "<value or label>"]},
 *                  {"check": "<sel>"}, {"uncheck": "<sel>"}, {"press": ["<sel>", "Enter"]},
 *                  {"upload": ["<file input sel>", "<file name or [names]>"]},
 *                  {"uploadVia": ["<sel of the button that opens the file chooser>", "<file name or [names]>"]},
 *                  {"hover": "<sel>"}, {"wait": "<sel>"}, {"waitHidden": "<sel>"},
 *                  {"waitUrl": "<regex>"}, {"settle": 1500}, {"newTab": "<sel that opens one>"},
 *                  {"closeTab": true}, {"digest": true} ],
 *     "files_dir": "<folder upload file names resolve against>"?  (the product's files folder),
 *     "probes": { "<name>": "<selector>", ... }      checked at the end: count + short readback
 *   }
 *   Selectors are Playwright selectors (css, text=, role=button[name="…"], …).
 *   Fill values are TEST DATA from the sheet, never a credential. `digest`
 *   records the in-page observation library's digest (observe.ts) at that
 *   point. Every action is bounded (15 s); a failure ends the run with the
 *   steps taken and the error named — probes already resolved stay reported.
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { OBSERVE_JS } from "./observe.ts";
import { runTool } from "./support.ts";
import { FIELD_SELECTORS, resolvePlan, totp, validateLogin } from "./auth.ts";
import type { FieldKey, LoginConfig, ResolvedStage } from "./auth.ts";

const argv = process.argv.slice(2);
const specPath = argv.find((a) => !a.startsWith("--"));
const CHECK = argv.includes("--check");
if (!specPath) {
  console.error("usage: node probe.ts <spec.json> [--check]");
  process.exit(2);
}
const spec = JSON.parse(readFileSync(resolve(specPath), "utf8"));
const PW = resolve(spec.playwright ?? `${homedir()}/.ai-lens/walker/node_modules/playwright`);
const pwOk = existsSync(`${PW}/package.json`) || existsSync(`${PW}/index.js`);

interface Creds { url: string; user: string; pass: string; extra: string[]; stages?: ResolvedStage[] }
const missing: string[] = [];
let creds: Creds | null = null;
try {
  creds = resolveCreds(spec.credentials ?? {});
} catch (e) {
  missing.push(String((e as Error).message));
}
if (!pwOk) missing.push("playwright");
if (CHECK) {
  console.log(JSON.stringify({ ready: !missing.length, missing, playwright: pwOk ? PW : null, login_source: spec.credentials?.plan ? (spec.credentials.plan.mode === "none" ? "no login" : "plan") : spec.credentials?.sheet ? "sheet" : spec.credentials?.env ? "env" : "none" }));
  process.exit(missing.length ? 1 : 0);
}
if (missing.length || !creds) {
  console.log(JSON.stringify({ error: `not ready: ${missing.join("; ")}`, steps: [], probes: {} }));
  process.exit(1);
}

function readEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const [k, ...v] = t.split("=");
    env[k!.trim()] = v.join("=").trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

/** Values exist only inside this function's result; nothing here prints. */
function resolveCreds(c: any): Creds {
  if (c.plan) {
    const plan = c.plan as LoginConfig;
    const problems = validateLogin(plan);
    if (problems.length) throw new Error(`login plan: ${problems.join("; ")}`);
    const env = c.env?.file && existsSync(c.env.file) ? readEnv(c.env.file) : {};
    let row: Record<string, string> | null = null;
    let urlCol: string | undefined;
    if (c.sheet?.file && existsSync(c.sheet.file)) {
      const s = c.sheet;
      const r = runTool("parse-sheet", [s.file, ...(s.tab ? [s.tab] : []), ...(s.map ? ["--map", typeof s.map === "string" ? s.map : JSON.stringify(s.map)] : [])], { timeoutMs: 60_000 });
      if (r.status === 0) {
        const parsed = JSON.parse(r.stdout);
        const idCol: string | undefined = parsed.roles?.id;
        row = idCol ? (parsed.rows ?? []).find((x: Record<string, string>) => String(x[idCol] ?? "").trim().toLowerCase() === String(s.tc ?? "").toLowerCase()) ?? null : null;
        urlCol = parsed.roles?.url ?? parsed.url_columns?.[0];
      }
    }
    const fallbackUrl = spec.url ?? ((urlCol && row && String(row[urlCol] ?? "").trim()) || (c.env?.url_key ? env[c.env.url_key] ?? "" : ""));
    const r = resolvePlan(plan, row, env, fallbackUrl);
    if (!r.url) throw new Error("no URL to open: set login.url, a URL column in the test data, or credentials.env.url_key");
    return { url: r.url, user: "", pass: "", extra: [], stages: r.stages };
  }
  if (c.sheet) {
    const s = c.sheet;
    if (!s.file || !existsSync(s.file)) throw new Error(`sheet not found: ${s.file ?? "(unset)"}`);
    const args = [s.file, ...(s.tab ? [s.tab] : []), ...(s.map ? ["--map", typeof s.map === "string" ? s.map : JSON.stringify(s.map)] : [])];
    const r = runTool("parse-sheet", args, { timeoutMs: 60_000 });
    if (r.status !== 0) throw new Error(`parse-sheet failed: ${r.stderr.trim().split("\n")[0]}`);
    const parsed = JSON.parse(r.stdout);
    const rows: Record<string, string>[] = parsed.rows ?? [];
    const idCol: string | undefined = parsed.roles?.id;
    const row = idCol
      ? rows.find((x) => String(x[idCol] ?? "").trim().toLowerCase() === String(s.tc ?? "").toLowerCase())
      : rows[(parsed.row_numbers ?? []).indexOf(Number(String(s.tc ?? "").replace(/^ROW-/i, "")))];
    if (!row) throw new Error(`no test-data row for ${s.tc} (id column: ${idCol ?? "not found"})`);
    const sets = (parsed.credential_sets ?? []).filter((x: any) => x.user && x.password);
    const set = s.role
      ? sets.find((x: any) => String(x.role).toLowerCase() === String(s.role).toLowerCase())
      : sets.find((x: any) => String(row[x.user] ?? "").trim() && String(row[x.password] ?? "").trim()) ?? sets[0];
    if (!set) throw new Error(s.role ? `no credential set with role "${s.role}"` : "the sheet has no credential columns");
    const urlCol: string | undefined = parsed.roles?.url ?? parsed.url_columns?.[0];
    const env = c.env?.file && existsSync(c.env.file) ? readEnv(c.env.file) : {};
    const out: Creds = {
      url: spec.url ?? ((urlCol && String(row[urlCol] ?? "").trim()) || (c.env?.url_key ? env[c.env.url_key] : "") || ""),
      user: String(row[set.user] ?? "").trim() || (c.env?.user_key ? env[c.env.user_key] : "") || "",
      pass: String(row[set.password] ?? "").trim() || (c.env?.pass_key ? env[c.env.pass_key] : "") || "",
      extra: (set.extra ?? []).map((col: string) => String(row[col] ?? "").trim()),
    };
    const lack = (["url", "user", "pass"] as const).filter((k) => !out[k]);
    if (lack.length) throw new Error(`test-data row lacks ${lack.join("/")} (names checked: ${[urlCol ?? "no URL column", set.user, set.password].join(", ")})`);
    return out;
  }
  if (c.env) {
    const e = c.env;
    if (!e.file || !existsSync(e.file)) throw new Error(`env file not found: ${e.file ?? "(unset)"}`);
    const env = readEnv(e.file);
    const lack = [e.url_key, e.user_key, e.pass_key].filter((k) => !k || !env[k]);
    if (lack.length) throw new Error(`env file lacks key(s) ${lack.join(", ")}`);
    return { url: spec.url ?? env[e.url_key], user: env[e.user_key], pass: env[e.pass_key], extra: [] };
  }
  throw new Error("spec.credentials needs a plan, a sheet or an env entry");
}

// ── browser ────────────────────────────────────────────────────────────────
const { chromium } = createRequire(import.meta.url)(PW);
const T = 15_000;
const out: { steps: string[]; probes: Record<string, { selector: string; count: number; text: string | null }>; digests?: unknown[]; error?: string; url?: string } = { steps: [], probes: {} };
const browser = await chromium.launch({ headless: spec.headless !== false });
const ctx = await browser.newContext();
await ctx.addInitScript({ content: OBSERVE_JS });
let page = await ctx.newPage();
const loc = (sel: string) => page.locator(sel).first();
/** Upload file names → absolute paths in the files folder; a missing file stops the run, named. */
const filesOf = (v: string | string[]): string[] =>
  (Array.isArray(v) ? v : [v]).map((name) => {
    const p = isAbsolute(name) ? name : resolve(spec.files_dir ?? ".", name);
    if (!existsSync(p)) throw new Error(`upload file not found: ${name}${spec.files_dir ? ` (looked in ${spec.files_dir})` : ""}`);
    return p;
  });
const clip = (s: unknown, n = 120) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** One field of a stage on the page: a locator, or the 4–8 one-character boxes of a split code. */
async function fieldFor(key: string): Promise<any | any[] | null> {
  if (/^[#.[]|^css:/.test(key)) {
    const l = page.locator(key.replace(/^css:/, "")).first();
    return (await l.count()) && (await l.isVisible()) ? l : null;
  }
  for (const sel of FIELD_SELECTORS[key as FieldKey] ?? []) {
    const l = page.locator(`${sel}:visible`).first();
    if (await l.count()) return l;
  }
  if (key === "otp") {
    const boxes = page.locator('input[maxlength="1"]:visible');
    const n = await boxes.count();
    if (n >= 4 && n <= 8) return Array.from({ length: n }, (_, i) => boxes.nth(i));
  }
  return null;
}

async function stageLogin(stages: ResolvedStage[]): Promise<boolean> {
  for (const [i, st] of stages.entries()) {
    let found: [ResolvedStage["fields"][number], any][] = [];
    for (let n = 0; n < 50; n++) {
      found = [];
      for (const f of st.fields) {
        const el = await fieldFor(f.key);
        if (!el) break;
        found.push([f, el]);
      }
      if (found.length === st.fields.length) break;
      await page.waitForTimeout(300);
    }
    if (found.length !== st.fields.length) {
      out.steps.push(`login step ${i + 1}: field ${st.fields[found.length]?.key} not found`);
      return false;
    }
    for (const [f, el] of found) {
      const v = f.totp ? totp(f.totp) : f.v ?? "";
      if (Array.isArray(el)) for (const [j, b] of el.entries()) await b.fill(v[j] ?? "");
      else await el.fill(v);
    }
    const re = st.submit ? new RegExp(st.submit, "i") : /log\s*in|sign\s*in|submit|continue|next|verify|confirm|send|get\s*(otp|code)|proceed/i;
    const btn = page.getByRole("button", { name: re }).first();
    if (await btn.count()) await btn.click();
    else {
      const last = found[found.length - 1]![1];
      await (Array.isArray(last) ? last[last.length - 1] : last).press("Enter");
    }
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    out.steps.push(`login step ${i + 1}: ${st.fields.map((f) => f.key).join(" + ")} submitted`);
  }
  const last = stages[stages.length - 1];
  for (let n = 0; n < 30 && last; n++) {
    let still = false;
    for (const f of last.fields) if (await fieldFor(f.key)) still = true;
    if (!still) return true;
    await page.waitForTimeout(300);
  }
  return !last;
}

async function login(): Promise<boolean> {
  await page.goto(creds!.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (creds!.stages) {
    if (!creds!.stages.length) { out.steps.push("no login — the app opens directly"); return true; }
    return stageLogin(creds!.stages);
  }
  const L = spec.login;
  if (L) {
    for (const [i, sel] of ((L.extra ?? []) as string[]).entries()) if (creds!.extra[i]) await page.fill(sel, creds!.extra[i]!);
    await page.fill(L.user, creds!.user);
    await page.fill(L.pass, creds!.pass);
    await page.click(L.submit);
    await page.waitForLoadState("domcontentloaded");
  } else {
    for (let stage = 0; stage < 3; stage++) {
      const pw = page.locator('input[type="password"]:visible').first();
      const user = page.locator('input[type="text"]:visible, input[type="email"]:visible, input:not([type]):visible').first();
      const hasPw = (await pw.count()) > 0;
      const hasUser = (await user.count()) > 0;
      if (!hasPw && !hasUser) break;
      if (hasUser) await user.fill(creds!.user);
      if (hasPw) await pw.fill(creds!.pass);
      const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible').first();
      if ((await submit.count()) > 0) await submit.click();
      else await (hasPw ? pw : user).press("Enter");
      await page.waitForLoadState("domcontentloaded");
      await page.waitForFunction(() => !document.querySelector('input[type="password"]'), null, { timeout: 10_000 }).catch(() => {});
      if ((await page.locator('input[type="password"]:visible').count()) === 0) break;
    }
  }
  return (await page.locator('input[type="password"]:visible').count()) === 0;
}

try {
  if (!(await login())) {
    out.steps.push(creds!.stages ? "login-FAILED: the last login step's fields are still visible" : "login-FAILED: a password field is still visible");
    console.log(JSON.stringify(out));
    await browser.close();
    process.exit(1);
  }
  out.steps.push("login-ok");
  const origin = new URL(page.url()).origin;
  const abs = (p: string) => (/^https?:/.test(p) ? p : origin + p);
  if (spec.start) {
    await page.goto(abs(spec.start), { waitUntil: "domcontentloaded", timeout: 30_000 });
    out.steps.push(`goto ${spec.start}`);
  }
  const tabs: any[] = [];
  for (const a of (spec.actions ?? []) as Record<string, any>[]) {
    const [k, v] = Object.entries(a)[0]!;
    switch (k) {
      case "goto": await page.goto(abs(v), { waitUntil: "domcontentloaded", timeout: 30_000 }); break;
      case "click": await loc(v).click({ timeout: T }); break;
      case "fill": await loc(v[0]).fill(String(v[1]), { timeout: T }); break;
      case "type": await loc(v[0]).pressSequentially(String(v[1]), { delay: 40, timeout: T }); break;
      case "select": await loc(v[0]).selectOption(String(v[1]), { timeout: T }).catch(async () => { await loc(v[0]).selectOption({ label: String(v[1]) }, { timeout: T }); }); break;
      case "check": await loc(v).check({ timeout: T }); break;
      case "upload": await loc(v[0]).setInputFiles(filesOf(v[1]), { timeout: T }); break;
      case "uploadVia": {
        const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: T }), loc(v[0]).click({ timeout: T })]);
        await chooser.setFiles(filesOf(v[1]));
        break;
      }
      case "uncheck": await loc(v).uncheck({ timeout: T }); break;
      case "press": await loc(v[0]).press(String(v[1]), { timeout: T }); break;
      case "hover": await loc(v).hover({ timeout: T }); break;
      case "wait": await loc(v).waitFor({ state: "visible", timeout: T }); break;
      case "waitHidden": await loc(v).waitFor({ state: "hidden", timeout: T }); break;
      case "waitUrl": await page.waitForURL(new RegExp(String(v)), { timeout: T }); break;
      case "settle": await page.waitForTimeout(Math.min(Number(v) || 1000, 5000)); break;
      case "newTab": {
        const [tab] = await Promise.all([ctx.waitForEvent("page", { timeout: T }), loc(v).click({ timeout: T })]);
        await tab.waitForLoadState("domcontentloaded");
        tabs.push(page);
        page = tab;
        break;
      }
      case "closeTab": await page.close(); page = tabs.pop() ?? (await ctx.newPage()); break;
      case "digest": (out.digests ??= []).push(await page.evaluate((o: unknown) => (window as any).__aiLens.digest(o), typeof v === "object" ? v : {})); break;
      default: throw new Error(`unknown action "${k}"`);
    }
    out.steps.push(`${k} ${clip(Array.isArray(v) ? v[0] : typeof v === "object" ? "" : v, 60)}`.trim());
  }
  for (const [name, sel] of Object.entries((spec.probes ?? {}) as Record<string, string>)) {
    const l = page.locator(sel);
    const count = await l.count();
    out.probes[name] = {
      selector: sel,
      count,
      text: count === 1 ? clip(await l.first().evaluate((el: any) => (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? el.value : el.textContent))) : null,
    };
  }
  out.url = page.url().replace(/^https?:\/\/[^/]+/, "").split("?")[0];
} catch (err) {
  out.error = clip(err instanceof Error ? err.message : err, 300);
} finally {
  await browser.close();
}
console.log(JSON.stringify(out, null, 1));
process.exit(out.error ? 1 : 0);
