#!/usr/bin/env node
/**
 * mint-session.ts — log in ONCE in a private process and save the resulting
 * Playwright storageState, so the MCP browser can start already authenticated
 * and the credential VALUE never reaches the agent at all.
 *
 * WHY THIS EXISTS
 * ---------------
 * The two agents held opposite credential doctrines for the same product:
 * the script writer forbids the MCP browser for authenticated capture and
 * mandates a scripted probe, while tc-explorer walks via MCP and therefore
 * types the password through an MCP tool parameter — which puts the value in
 * that agent's transcript at every login. Permission rules cannot fix that;
 * only removing the login from the agent's hands can.
 *
 * This script is the convergence: credentials are read and used entirely
 * inside THIS process, and what comes out is a session file. It prints
 * diagnostics only — never a credential value, never a full URL with a query
 * string.
 *
 * USAGE
 *   # PREFERRED — credentials and URL from the run's test-data sheet (any layout;
 *   # the bundled parser detects the id / user / password / URL columns)
 *   node mint-session.ts --sheet <TestData.xlsx|.csv> [--tab <name>] --tc <ID>
 *        --out <state.json> [--role <credential-set role>] [--id-col C]
 *        [--user-col C] [--pass-col C] [--url-col C] [--url <login-url>]
 *        [--header-row N] [--map <json|file>] [--headed] [--timeout 45000]
 *
 *   # LEGACY fallback — from an env file
 *   node mint-session.ts --env <env-file> --out <state.json>
 *        (--url <login-url> | --url-key APP_URL)
 *        [--user-key APP_USER1_USERNAME] [--pass-key APP_USER1_PASSWORD]
 *        [--headed] [--timeout 45000]
 *
 *   The flag is --env, not --env-file: node owns --env-file and eats it.
 *   Prefer --url-key so the product URL stays in-process as well.
 *
 * Then point the MCP server at the file (see the skill's Credentials and
 * permissions section) and restart the session:
 *   "args": ["@playwright/mcp@latest", "--headless", "--storage-state", "<state.json>"]
 *
 * HONEST LIMITS
 *   - The session EXPIRES. Re-mint when the walk lands on the login screen.
 *   - The MCP server reads --storage-state at STARTUP, so the file must exist
 *     before the session begins; a mid-session mint needs a restart.
 *   - The state file holds live session cookies. Treat it as a secret: keep it
 *     out of every repo, and prefer a path under the session scratchpad.
 */

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));

// Resolve playwright from the plugin's walker toolkit first (provisioned by
// /setup at ~/.ai-lens/walker), then from wherever this runs.
import { homedir } from 'node:os';
import { join as joinPath } from 'node:path';
const walkerRequire = createRequire(joinPath(homedir(), '.ai-lens', 'walker', 'package.json'));
const localRequire = createRequire(import.meta.url);
// Playwright is resolved at run time from the walker toolkit, so it is not a
// dependency of this repo and its types are not installed. The handles below
// are deliberately untyped for that reason — not through laziness.
/* eslint-disable @typescript-eslint/no-explicit-any */
const require = (id: string): any => { try { return walkerRequire(id); } catch { return localRequire(id); } };
const argv = process.argv.slice(2);
const val = <D extends string | null>(n: string, d: D = null as D): string | D => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (n: string): boolean => argv.includes(n);

// NOTE: the flag is `--env`, NOT `--env-file`. Node itself owns `--env-file`
// and consumes it before the script ever sees it, so a script flag by that
// name silently never arrives. (Found by testing: `node mint-session.ts
// --env-file X` failed inside node with "not found", never reaching main.)
const envFile = val('--env') ?? val('--envfile');
const sheet = val('--sheet');
const out = val('--out');
const timeout = parseInt(val('--timeout') ?? '45000', 10);

const USAGE =
  'usage: mint-session.ts --sheet <TestData.xlsx> [--tab N] --tc <ID> --out <state.json> ' +
  '[--role R] [--id-col C] [--user-col C] [--pass-col C] [--url-col C] [--url <login-url>]\n' +
  '   or: mint-session.ts --env <env-file> --out <state.json> ' +
  '(--url <login-url> | --url-key <ENV_KEY>) [--user-key K] [--pass-key K]\n' +
  '       [--headed] [--timeout ms]';

if (argv.includes('--env-file')) {
  console.error('--env-file is a NODE flag and never reaches this script. Use --env instead.');
  console.error(USAGE);
  process.exit(2);
}
if (!out || (!sheet && !envFile)) {
  console.error(USAGE);
  process.exit(2);
}

// --- credentials: read here, used here, never printed -----------------------
// The run's Test Data workbook is the source of record (URL + user/password
// per TC). An env file is the legacy fallback for products whose sheets do
// not carry credential columns.
let url: string | null | undefined;
let credUser: string | undefined;
let credPass: string | undefined;
let sourceNote: string;

if (sheet) {
  const tc = val('--tc');
  if (!tc) { console.error('--tc <ID> is required with --sheet'); process.exit(2); }
  const parser = [
    join(here, 'parse-sheet.ts'),
  ].find((p) => existsSync(p));
  if (!parser) { console.error('bundled parse-sheet.ts not found next to this script'); process.exit(2); }
  const args = [parser, sheet];
  const tab = val('--tab');
  if (tab) args.push(tab);
  const headerRow = val('--header-row');
  if (headerRow) args.push('--header-row', headerRow);
  const mapSpec = val('--map');
  if (mapSpec) args.push('--map', mapSpec);
  let parsed: any;
  try {
    parsed = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch (e) {
    console.error(`could not parse the workbook: ${(e as Error).message.split('\n')[0]}`);
    process.exit(2);
  }
  const rows = parsed.rows || [];
  const idCol =
    val('--id-col') || parsed.roles?.id || parsed.headers?.find((h: string) => /^test ?case ?id$/i.test(String(h).trim()));
  if (!idCol && !/^ROW-\d+$/i.test(tc)) { console.error(`no test-case id column found — pass --id-col, or a ROW-<n> id (columns: ${(parsed.headers || []).join(' | ')})`); process.exit(2); }
  const row = idCol
    ? rows.find((r: Record<string, string>) => String(r[idCol] ?? '').trim().toLowerCase() === tc.toLowerCase())
    : rows[(parsed.row_numbers || []).indexOf(Number(tc.replace(/^ROW-/i, '')))];
  if (!row) { console.error(`no row for ${tc} in the sheet`); process.exit(2); }
  // explicit columns > --role > the first detected credential set this TC fills
  const sets = (parsed.credential_sets || []).filter((c: any) => c.user && c.password);
  const role = val('--role');
  const set = role
    ? sets.find((c: any) => c.role.toLowerCase() === role.toLowerCase())
    : sets.find((c: any) => String(row[c.user] ?? '').trim() && String(row[c.password] ?? '').trim()) ?? sets[0];
  if (role && !set) { console.error(`no credential set "${role}" — detected: ${sets.map((c: any) => c.role).join(', ') || 'none'}`); process.exit(2); }
  const userCol = val('--user-col') || set?.user;
  const passCol = val('--pass-col') || set?.password;
  if (!userCol || !passCol) {
    console.error('no user/password column pair detected in the sheet — pass --user-col/--pass-col, or use --env');
    process.exit(2);
  }
  const urlCol = val('--url-col') || parsed.roles?.url || parsed.url_columns?.[0] || 'URL';
  credUser = String(row[userCol] ?? '').trim();
  credPass = String(row[passCol] ?? '').trim();
  url = val('--url') || String(row[urlCol] ?? '').trim();
  if (!credUser || !credPass) {
    console.error(`${tc}'s row has no ${userCol}/${passCol} value — use a sheet that carries credentials, or --env as a fallback`);
    process.exit(2);
  }
  if (!url) {
    console.error(`${tc}'s row has no ${urlCol} value — pass --url <login-url>`);
    process.exit(2);
  }
  sourceNote = `sheet columns: ${userCol} / ${passCol} / ${urlCol} (TC ${tc})`;
} else {
  if (!envFile || !existsSync(envFile)) {
    console.error(`env file not found: ${envFile}`);
    process.exit(2);
  }
  const env: Record<string, string> = {};
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) env[m[1]!] = m[2]!.trim().replace(/^['"]|['"]$/g, '');
  }
  const pick = (explicit: string | null, re: RegExp): string | null =>
    explicit || (Object.keys(env).find((k) => re.test(k)) ?? null);
  const urlKey = val('--url-key');
  url = urlKey ? env[urlKey] : val('--url');
  if (!url) {
    console.error(`env key ${urlKey} not found in ${envFile} — keys present: ${Object.keys(env).join(', ')}`);
    process.exit(2);
  }
  const userKey = pick(val('--user-key'), /USER(NAME)?$|_USER$|LOGIN/i);
  const passKey = pick(val('--pass-key'), /PASS(WORD)?$/i);
  if (!userKey || !passKey) {
    console.error(`could not identify credential keys in ${envFile} — pass --user-key / --pass-key (NAMES, not values)`);
    console.error(`keys present: ${Object.keys(env).join(', ')}`);
    process.exit(2);
  }
  credUser = env[userKey];
  credPass = env[passKey];
  if (!credUser || !credPass) {
    console.error(`env key ${!credUser ? userKey : passKey} is empty in ${envFile}`);
    process.exit(2);
  }
  sourceNote = `env keys: ${userKey} / ${passKey}`;
}
console.log(`using ${sourceNote}   (values never printed)`);

let chromium: any;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('playwright is not resolvable — install it, or run this from a directory where it is');
  process.exit(2);
}

const browser = await chromium.launch({ headless: !flag('--headed') });
const context = await browser.newContext();
const page = await context.newPage();

const safe = (u: string): string => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return '<unparseable>'; } };

try {
  await page.goto(url!, { waitUntil: 'domcontentloaded', timeout });

  // Bounded fill-submit: works on single- and multi-stage logins without
  // knowing the product's field ids. Up to 3 stages, then give up honestly.
  let stage = 0;
  while (stage < 3) {
    stage++;
    const pw = page.locator('input[type="password"]:visible').first();
    const user = page.locator('input[type="text"]:visible, input[type="email"]:visible, input:not([type]):visible').first();

    const hasPw = await pw.count().then((n: number) => n > 0).catch(() => false);
    const hasUser = await user.count().then((n: number) => n > 0).catch(() => false);
    if (!hasPw && !hasUser) break;

    if (hasUser) await user.fill(credUser!).catch(() => {});
    if (hasPw) await pw.fill(credPass!).catch(() => {});

    const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible, button:visible').first();
    if (await submit.count().then((n: number) => n > 0).catch(() => false)) {
      await Promise.allSettled([
        page.waitForLoadState('networkidle', { timeout }).catch(() => {}),
        submit.click({ timeout: 10000 }),
      ]);
    } else {
      await pw.press('Enter').catch(() => {});
      await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
    }
    await page.waitForTimeout(1500);

    const stillPw = await page.locator('input[type="password"]:visible').count().catch(() => 0);
    if (stillPw === 0) break;
  }

  const stillOnLogin = (await page.locator('input[type="password"]:visible').count().catch(() => 0)) > 0;
  const state = await context.storageState();
  writeFileSync(out, JSON.stringify(state, null, 1));

  console.log(`landed on : ${safe(page.url())}`);
  console.log(`login form still present: ${stillOnLogin ? 'YES' : 'no'}`);
  console.log(`cookies saved: ${state.cookies.length} · origins: ${state.origins.length}`);
  console.log(`storage state -> ${out}`);
  if (stillOnLogin) {
    console.log('\nRESULT: FAILED — a password field is still visible, so the session is NOT authenticated.');
    console.log('Check the env keys named above, the login URL, and whether the product needs an extra stage.');
    process.exit(1);
  }
  console.log('\nRESULT: OK — point the MCP server at this file with --storage-state and restart the session.');
} finally {
  await browser.close().catch(() => {});
}
