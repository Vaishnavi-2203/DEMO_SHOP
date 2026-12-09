/**
 * auth.ts — how a product signs in, for every agent. Not a CLI.
 *
 * WHY THIS EXISTS
 * ---------------
 * Logins are not all a username and a password. Some apps sign in with a phone
 * number and a one-time code, some with an email and a code, some in two or
 * three steps, and some have no login at all. A product's `login` block
 * describes its sign-in as ordered STAGES of fields, and says where each
 * value comes from — by NAME, never the value:
 *
 *   "login": {
 *     "mode": "form" | "none",                 // none: the app has no login
 *     "url":  "sheet:App URL" | "env:APP_URL" | "https://…",   // optional
 *     "stages": [
 *       { "fields": { "phone": "sheet:Mobile Number" }, "submit": "Send OTP" },
 *       { "fields": { "otp": "totp:APP_TOTP_SECRET" } }
 *     ]
 *   }
 *
 * Field keys: user, pass, phone, email, otp — found on the page by type,
 * autocomplete, name, id, placeholder and label — or a CSS selector for any
 * other field ("#tenant", "[name=company]"). Value sources:
 *   sheet:<column>   the test case's own test-data row
 *   env:<KEY>        a key in the product's env file
 *   totp:<KEY>       a base32 authenticator secret in the env file; the code is
 *                    computed at sign-in time (RFC 6238), never stored
 * A one-time code sent by SMS or email to a real device cannot be read by an
 * unattended run: use the environment's fixed test code (env:/sheet:) or its
 * authenticator secret (totp:).
 *
 * Without a `login` block nothing changes: the username + password form is
 * auto-detected, as before.
 */
import { createHmac } from "node:crypto";

export type FieldKey = "user" | "pass" | "phone" | "email" | "otp";
export const FIELD_KEYS: readonly FieldKey[] = [
  "user",
  "pass",
  "phone",
  "email",
  "otp",
];

export interface LoginStage {
  /** field key or CSS selector → value source */
  fields: Record<string, string>;
  /** text (or regex source) of the button that submits this stage */
  submit?: string;
}

export interface LoginConfig {
  mode?: "form" | "none";
  url?: string;
  stages?: LoginStage[];
  /** path segment of the login page, when the app has one */
  login_path?: string;
}

export interface Source {
  kind: "sheet" | "env" | "totp" | "literal";
  ref: string;
}

export function parseSource(src: string): Source {
  const m = /^(sheet|env|totp):(.+)$/i.exec(src.trim());
  if (m)
    return { kind: m[1]!.toLowerCase() as Source["kind"], ref: m[2]!.trim() };
  return { kind: "literal", ref: src.trim() };
}

/** A field value, or a TOTP secret to compute from at sign-in time. Values stay in-process. */
export interface ResolvedField {
  key: string;
  v?: string;
  totp?: string;
}

export interface ResolvedStage {
  fields: ResolvedField[];
  submit?: string;
}

export interface ResolvedPlan {
  url: string;
  stages: ResolvedStage[];
}

/** Problems with a login block, as sentences. Empty when it is usable. */
export function validateLogin(cfg: LoginConfig): string[] {
  const out: string[] = [];
  if (cfg.mode && cfg.mode !== "form" && cfg.mode !== "none")
    out.push(`login.mode "${cfg.mode}" is not "form" or "none"`);
  if (cfg.mode === "none" && cfg.stages?.length)
    out.push("login.mode is none but stages are given");
  for (const [i, st] of (cfg.stages ?? []).entries()) {
    if (!st.fields || !Object.keys(st.fields).length)
      out.push(`login.stages[${i}] has no fields`);
    for (const [k, src] of Object.entries(st.fields ?? {})) {
      const isSel = /^[#.[]|^css:/.test(k);
      if (!isSel && !FIELD_KEYS.includes(k as FieldKey))
        out.push(
          `login.stages[${i}].fields: "${k}" is not ${FIELD_KEYS.join("/")} or a CSS selector`,
        );
      const s = parseSource(src);
      if (s.kind === "literal")
        out.push(
          `login.stages[${i}].fields.${k} is a literal value — it must be sheet:<column>, env:<KEY> or totp:<KEY>; a login value never lives in the config (not repeated here)`,
        );
    }
  }
  if (cfg.url) {
    const s = parseSource(cfg.url);
    if (s.kind === "literal" && !/^https?:\/\//i.test(s.ref))
      out.push(
        `login.url "${cfg.url}" must be sheet:<column>, env:<KEY> or an http(s) URL`,
      );
  }
  return out;
}

/** The NAMES a plan reads — for briefs and reports. Never a value. */
export function describeLogin(cfg: LoginConfig | undefined): string {
  if (!cfg) return "username + password form, auto-detected";
  if (cfg.mode === "none") return "no login — the app opens directly";
  if (!cfg.stages?.length) return "username + password form, auto-detected";
  return cfg.stages
    .map(
      (st, i) =>
        `step ${i + 1}: ${Object.entries(st.fields)
          .map(([k, s]) => `${k} ← ${s}`)
          .join(", ")}${st.submit ? ` → "${st.submit}"` : ""}`,
    )
    .join("; ");
}

/**
 * Resolve a plan's values for one test case. `row` is the TC's test-data row
 * (sheet: sources), `env` the product's env file. Throws naming the missing
 * SOURCE, never a value.
 */
export function resolvePlan(
  cfg: LoginConfig,
  row: Record<string, string> | null,
  env: Record<string, string>,
  fallbackUrl = "",
): ResolvedPlan {
  const read = (src: string, what: string): string => {
    const s = parseSource(src);
    if (s.kind === "sheet") {
      if (!row)
        throw new Error(
          `${what} reads sheet column "${s.ref}" but there is no test-data row`,
        );
      const v = String(row[s.ref] ?? "").trim();
      if (!v)
        throw new Error(
          `${what}: sheet column "${s.ref}" is empty for this test case`,
        );
      return v;
    }
    if (s.kind === "env" || s.kind === "totp") {
      const v = (env[s.ref] ?? "").trim();
      if (!v) throw new Error(`${what}: env key ${s.ref} is empty or absent`);
      return v;
    }
    return s.ref;
  };
  const url = cfg.url ? read(cfg.url, "login.url") : fallbackUrl;
  const stages = (cfg.mode === "none" ? [] : (cfg.stages ?? [])).map(
    (st, i) => ({
      submit: st.submit,
      fields: Object.entries(st.fields).map(([key, src]) =>
        parseSource(src).kind === "totp"
          ? { key, totp: read(src, `step ${i + 1} ${key}`) }
          : { key, v: read(src, `step ${i + 1} ${key}`) },
      ),
    }),
  );
  return { url, stages };
}

// ── finding a field on the page ─────────────────────────────────────────────
// CSS lists, most specific first; the `i` flag makes attribute matches
// case-insensitive. Shared by the page script (querySelectorAll) and the
// probe (Playwright locators), so both find the same field.
export const FIELD_SELECTORS: Record<FieldKey, string[]> = {
  pass: ['input[type="password"]'],
  otp: [
    'input[autocomplete="one-time-code"]',
    'input[name*="otp" i]',
    'input[id*="otp" i]',
    'input[placeholder*="otp" i]',
    'input[aria-label*="otp" i]',
    'input[name*="code" i]',
    'input[id*="code" i]',
    'input[placeholder*="code" i]',
    'input[aria-label*="code" i]',
    'input[name*="passcode" i]',
    'input[name*="pin" i]',
    'input[id*="pin" i]',
  ],
  phone: [
    'input[type="tel"]',
    'input[autocomplete*="tel"]',
    'input[name*="phone" i]',
    'input[id*="phone" i]',
    'input[placeholder*="phone" i]',
    'input[aria-label*="phone" i]',
    'input[name*="mobile" i]',
    'input[id*="mobile" i]',
    'input[placeholder*="mobile" i]',
    'input[aria-label*="mobile" i]',
    'input[name*="msisdn" i]',
  ],
  email: [
    'input[type="email"]',
    'input[autocomplete="email"]',
    'input[name*="email" i]',
    'input[id*="email" i]',
    'input[placeholder*="email" i]',
  ],
  user: [
    'input[autocomplete="username"]',
    'input[name*="user" i]',
    'input[id*="user" i]',
    'input[name*="login" i]',
    'input[id*="login" i]',
    'input[type="email"]',
    'input[type="text"]',
    "input:not([type])",
  ],
};

// ── TOTP (RFC 6238, HMAC-SHA1, 6 digits, 30 s) ──────────────────────────────
export function base32Decode(s: string): Buffer {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = alpha.indexOf(ch);
    if (i < 0) throw new Error("the TOTP secret is not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(
  secretBase32: string,
  timeMs = Date.now(),
  digits = 6,
  stepSeconds = 30,
): string {
  return hotp(
    base32Decode(secretBase32),
    Math.floor(timeMs / 1000 / stepSeconds),
    digits,
  );
}

export function hotp(key: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", key).update(msg).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin =
    ((h[off]! & 0x7f) << 24) |
    (h[off + 1]! << 16) |
    (h[off + 2]! << 8) |
    h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/**
 * The same TOTP for the page script, via WebCrypto: the code is computed in
 * the page at the moment of sign-in, so a stale code is never filled.
 */
export const PAGE_TOTP_JS = `async function __aiLensTotp(secret) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.toUpperCase().replace(/[\\s=-]/g, '');
  let bits = 0, value = 0; const key = [];
  for (const ch of clean) { value = (value << 5) | alpha.indexOf(ch); bits += 5; if (bits >= 8) { key.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  const counter = Math.floor(Date.now() / 1000 / 30);
  const msg = new Uint8Array(8); let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const k = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, msg));
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 127) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1000000).padStart(6, '0');
}`;
