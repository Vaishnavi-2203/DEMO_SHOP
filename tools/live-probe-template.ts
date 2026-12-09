/**
 * live-probe-template.ts — credential-safe targeted live-DOM probe.
 *
 * COPY this template to scratch space and ADAPT the CONFIG + ACTIONS + PROBES
 * sections per run. It exists so locator capture NEVER requires reading
 * credential values into a shell, a transcript, or an MCP tool parameter:
 * values are parsed from the env file and used entirely inside this process.
 *
 * Output contract: a single JSON object on stdout — steps taken, per-probe
 * uniqueness counts, and short text readbacks. NEVER print credential values,
 * usernames, or the env file's contents; page data (wire numbers, amounts,
 * labels) is fine.
 *
 * Proven pattern: closes single-page locator gaps at ~3 minutes per probe.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// ── CONFIG (adapt per run) ──────────────────────────────────────────────────
// `--check`: resolve the login (sheet, then env file) and find the Playwright
// package, print only which are present, and exit — no browser, no login.
// Script generation runs it before a batch to know a live walk can happen.
const CHECK = process.argv.includes('--check');
const ARGS = process.argv.slice(2).filter((a) => a !== '--check');
const ENV_PATH = ARGS[0] && ARGS[0] !== '-' ? ARGS[0] : null; // credential env file (values stay in-process); pass '-' when SHEET below is set
const PLAYWRIGHT_PKG =
  ARGS[1] ??
  // default: the walker toolkit /setup provisions once per machine
  `${(await import('node:os')).homedir()}/.ai-lens/walker/node_modules/playwright/index.js`;
const URL_KEY = 'EXAMPLE_APP_URL'; // env key holding the entry URL
const USER_KEY = 'EXAMPLE_USER1_USERNAME'; // env keys for the login persona
const PASS_KEY = 'EXAMPLE_USER1_PASSWORD';
// Product login selectors, from the product note / KB. null = auto-detect:
// the visible password field, the text/email input before it, the submit
// button; up to 3 stages for multi-step logins. `extra` lists one selector per
// extra login field the sheet supplies (company id, tenant, ...).
/** Explicit login selectors. null = auto-detect the form (up to 3 stages). */
interface LoginConfig {
  user: string;
  pass: string;
  submit: string;
  /** One selector per extra login field the sheet supplies. */
  extra?: string[];
}
const LOGIN = null as LoginConfig | null; // e.g. { user: '#UserId', pass: '#Password', submit: '#LogOn', extra: ['#CompanyId'] }
// OPTIONAL sheet-mode: pull the login values from the run's test-data sheet
// (any layout) instead of an env file — values stay in-process; the bundled
// parser runs as a child of THIS process, never through the agent. The
// parser detects the id column, every credential set (role = the column
// prefix, e.g. "Approver") and the URL column; name a role or explicit
// columns only to override. Set SHEET and optionally still pass the env file
// as argv[2] — the sheet wins per field; the env file fills gaps.
// `parser` is REQUIRED once this template is copied out of the plugin/repo:
// pass the absolute path of the bundled parse-sheet.ts (or set
// AI_LENS_PARSER).
/** Pull the login values from the run's test-data sheet instead of an env file. */
interface SheetConfig {
  file: string;
  tc: string;
  /** REQUIRED once this file is copied out of the repo: path to parse-sheet.ts. */
  parser?: string | null;
  tab?: string | null;
  role?: string | null;
  idCol?: string | null;
  userCol?: string | null;
  passCol?: string | null;
  urlCol?: string | null;
  url?: string | null;
  headerRow?: number | string | null;
  map?: string | object | null;
}
const SHEET = null as SheetConfig | null; // e.g. { file: '/abs/TestData.xlsx', tc: 'TC_001', parser: '/abs/parse-sheet.ts' }

// ── credentials (values never leave this process) ───────────────────────────
// The TD sheet is AUTHORITATIVE per field; the env file (when given) fills
// whatever the sheet doesn't provide — commonly just the URL.
const env: Record<string, string> = {};
if (ENV_PATH) {
  for (const line of readFileSync(ENV_PATH, 'utf-8').split('\n')) {
    const t = line.trim();
    if (t && !t.startsWith('#') && t.includes('=')) {
      const [k, ...v] = t.split('=');
      env[k!.trim()] = v
        .join('=')
        .trim()
        .replace(/^["']|["']$/g, '');
    }
  }
}
/** The only values in this process that are credentials. Never logged. */
interface Creds {
  url: string;
  user: string;
  pass: string;
  extra?: string[];
}
let CREDS: Creds; // { url, user, pass }
if (SHEET) {
  const { execFileSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));
  const parser = [
    SHEET.parser,
    process.env.AI_LENS_PARSER,
    join(here, 'parse-sheet.ts'),
  ].find((p) => p && existsSync(p));
  if (!parser) {
    console.log(JSON.stringify({ error: 'parse-sheet.ts not found — set SHEET.parser to its absolute path' }));
    process.exit(1);
  }
  const args = [parser, SHEET.file];
  if (SHEET.tab) args.push(SHEET.tab);
  if (SHEET.headerRow) args.push('--header-row', String(SHEET.headerRow));
  if (SHEET.map) args.push('--map', typeof SHEET.map === 'string' ? SHEET.map : JSON.stringify(SHEET.map));
  const parsed = JSON.parse(
    execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  );
  const rows = parsed.rows || [];
  const idCol =
    SHEET.idCol ?? parsed.roles?.id ?? parsed.headers?.find((h: string) => /^test ?case ?id$/i.test(String(h).trim()));
  const row = idCol
    ? rows.find((r: Record<string, string>) => String(r[idCol] ?? '').trim().toLowerCase() === String(SHEET.tc).toLowerCase())
    : rows[(parsed.row_numbers || []).indexOf(Number(String(SHEET.tc).replace(/^ROW-/i, '')))];
  if (!row) {
    console.log(JSON.stringify({ error: `no TD row for ${SHEET.tc} (id column: ${idCol ?? 'not found'})` }));
    process.exit(1);
  }
  const sets = (parsed.credential_sets || []).filter((c: any) => c.user && c.password);
  const set = SHEET.role
    ? sets.find((c: any) => c.role.toLowerCase() === String(SHEET.role).toLowerCase())
    : sets.find((c: any) => String(row[c.user] ?? '').trim() && String(row[c.password] ?? '').trim()) ?? sets[0];
  const urlCol = SHEET.urlCol ?? parsed.roles?.url ?? parsed.url_columns?.[0];
  const userCol = SHEET.userCol ?? set?.user;
  const passCol = SHEET.passCol ?? set?.password;
  CREDS = {
    url: SHEET.url ?? ((urlCol && String(row[urlCol] ?? '').trim()) || env[URL_KEY] || ''),
    user: (userCol && String(row[userCol] ?? '').trim()) || env[USER_KEY] || '',
    pass: (passCol && String(row[passCol] ?? '').trim()) || env[PASS_KEY] || '',
    extra: ((SHEET.userCol ? [] : set?.extra ?? []) as string[]).map((c) => String(row[c] ?? '').trim()),
  };
  const missing = (['url', 'user', 'pass'] as const).filter((k) => !CREDS[k]);
  if (missing.length) {
    console.log(
      JSON.stringify({
        ready: false,
        missing,
        error: `TD row (with env fallback) still lacks ${missing.join('/')} — fill SHEET.url or provide an env file`,
      })
    );
    process.exit(1);
  }
} else {
  if (!ENV_PATH) {
    console.log(JSON.stringify({ error: 'no credential source: pass an env file as argv[2] or set SHEET' }));
    process.exit(1);
  }
  if (!env[URL_KEY] || !env[USER_KEY] || !env[PASS_KEY]) {
    console.log(
      JSON.stringify({ error: `env keys missing (need ${URL_KEY}, ${USER_KEY}, ${PASS_KEY})` })
    );
    process.exit(1);
  }
  CREDS = { url: env[URL_KEY], user: env[USER_KEY], pass: env[PASS_KEY] };
}

if (CHECK) {
  const { existsSync: present } = await import('node:fs');
  const playwright = present(PLAYWRIGHT_PKG);
  console.log(JSON.stringify({ ready: playwright, missing: playwright ? [] : ['playwright'] }));
  process.exit(playwright ? 0 : 1);
}

const require = createRequire(import.meta.url);
const { chromium } = require(PLAYWRIGHT_PKG);

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext();
const page = await ctx.newPage();
interface ProbeResult {
  selector: string;
  count: number;
  text: string | null;
}
const out: {
  steps: string[];
  probes: Record<string, ProbeResult>;
  error?: string;
} = { steps: [], probes: {} };

/** Verify a selector resolves uniquely; record count + short text readback. */
async function probe(pageLike: any, name: string, selector: string): Promise<void> {
  const loc = pageLike.locator(selector);
  const count = await loc.count();
  out.probes[name] = {
    selector,
    count,
    // a form field's shown value is its value, not its (empty) text content
    text:
      count === 1
        ? String(
            (await loc.evaluate((el: HTMLInputElement) =>
              /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? el.value : el.textContent,
            )) ?? '',
          )
            .trim()
            .slice(0, 120)
        : null,
  };
}

try {
  // ── login (single place credential values are used) ───────────────────────
  await page.goto(CREDS.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (LOGIN) {
    for (const [i, sel] of (LOGIN.extra ?? []).entries()) if (CREDS.extra?.[i]) await page.fill(sel, CREDS.extra[i]);
    await page.fill(LOGIN.user, CREDS.user);
    await page.fill(LOGIN.pass, CREDS.pass);
    await page.click(LOGIN.submit);
    await page.waitForLoadState('domcontentloaded');
  } else {
    for (let stage = 0; stage < 3; stage++) {
      const pw = page.locator('input[type="password"]:visible').first();
      const user = page
        .locator('input[type="text"]:visible, input[type="email"]:visible, input:not([type]):visible')
        .first();
      const hasPw = (await pw.count()) > 0;
      const hasUser = (await user.count()) > 0;
      if (!hasPw && !hasUser) break;
      if (hasUser) await user.fill(CREDS.user);
      if (hasPw) await pw.fill(CREDS.pass);
      const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible').first();
      if ((await submit.count()) > 0) await submit.click();
      else await (hasPw ? pw : user).press('Enter');
      await page.waitForLoadState('domcontentloaded');
      await page.waitForFunction(() => !document.querySelector('input[type="password"]'), null, { timeout: 10000 }).catch(() => {});
      if ((await page.locator('input[type="password"]:visible').count()) === 0) break;
    }
  }
  if ((await page.locator('input[type="password"]:visible').count()) > 0) {
    out.steps.push('login-FAILED: a password field is still visible');
    console.log(JSON.stringify(out));
    await browser.close();
    process.exit(1);
  }
  out.steps.push('login-ok');
  const origin = new URL(page.url()).origin;

  // ── ACTIONS (adapt per run) ────────────────────────────────────────────────
  // Patterns that matter (learned live):
  //  - fields with handlers (Seq/amount/lookup): use pressSequentially(+delay),
  //    then waitForTimeout(~1500) to let onchange effects settle;
  //  - new-tab links: const [tab] = await Promise.all([
  //      ctx.waitForEvent("page"), page.locator(SEL).first().click()]);
  //    await tab.waitForURL((u) => u.toString() !== "about:blank");
  //    await tab.waitForLoadState("domcontentloaded"); — probe BEFORE closing;
  //  - re-searching may need fresh navigation (check the product's KB quirks).
  await page.goto(origin + '/CHANGE/ME', { waitUntil: 'domcontentloaded', timeout: 30000 });
  out.steps.push('nav-ok');

  // ── PROBES (adapt per run) ─────────────────────────────────────────────────
  await probe(page, 'example-heading', 'h1');
} catch (err) {
  out.error = String(err).slice(0, 300);
} finally {
  await browser.close();
}
console.log(JSON.stringify(out, null, 1));
