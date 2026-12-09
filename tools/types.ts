/**
 * types.ts — the shapes that cross a process boundary.
 *
 * Every helper in tools/ is a standalone CLI: an agent runs it with `node`
 * and reads its stdout as JSON. Those payloads are the real contract between
 * the tools, the skills and the agents, so they are declared once here rather
 * than re-guessed at each call site.
 *
 * Deliberately NOT typed here: each tool's internals. The tools were ported
 * verbatim from a proven JavaScript toolkit and their behaviour is pinned by
 * tests/parity.test.ts — types describe what they emit, they do not reshape
 * how they work.
 */

// ── sheet parsing (parse-sheet.ts) ─────────────────────────────────────────

/** The closed set of column roles a test-case sheet can carry. */
export type Role =
  | "id"
  | "title"
  | "steps"
  | "expected"
  | "preconditions"
  | "module"
  | "test_data"
  | "step_no"
  | "td_id"
  | "url";

/** role → the sheet header that fills it. A role may be absent. */
export type RoleMap = Partial<Record<Role, string>>;

/**
 * A login set found by pairing columns, named by COLUMN NAME only — never a
 * value. `user` or `password` is null when only one half was found (a
 * username column with no password beside it is still a credential column).
 */
export interface CredentialSet {
  role: string;
  user: string | null;
  password: string | null;
  extra: string[];
}

export interface Detected {
  roles: RoleMap;
  credential_sets: CredentialSet[];
}

/** One sheet row, keyed by header. Duplicate headers become `Name__2`. */
export type Row = Record<string, string>;

/** A sheet reduced to a header row plus data rows. */
export interface Table {
  headers: string[];
  rows: Row[];
  /** 1-based sheet row number for each entry of `rows`. */
  rowNumbers: number[];
  duplicates: string[];
}

export interface TestStep {
  n: number;
  action: string;
  expected?: string;
  data?: string;
}

/** The canonical test case. This is what an agent is handed — never a sheet. */
export interface TestCase {
  id: string;
  title: string;
  module: string;
  preconditions: string;
  steps: TestStep[];
  expected: string[];
  test_data: string;
  /** Every other non-credential column, keyed by its header verbatim. */
  extra?: Record<string, string>;
  source_rows: number[];
  /** Present when the sheet had no id column and the id is `ROW-<n>`. */
  id_synthesized?: boolean;
}

export type Layout = "row-per-tc" | "row-per-step" | "mixed";
export type Confidence = "high" | "medium" | "low";

export interface NormalizeResult {
  layout: Layout;
  tcs: TestCase[];
  total_tcs: number;
  extraCols: string[];
  warnings: string[];
}

/** A saved, confirmed column mapping — `products.<key>.sheet` in the config. */
export interface SheetProfile {
  tab?: string | null;
  header_row?: number | null;
  columns?: Partial<Record<Role, string | null>>;
  credentials?: CredentialSet[];
}

// ── product configuration (~/.ai-lens/config.json) ─────────────────────────

export type KbFormat = "okf" | "legacy";

/** Credential LOCATIONS, never values: an env file plus key NAMES. */
export interface CredentialRef {
  env_file: string;
  url_key?: string;
  user_key?: string;
  pass_key?: string;
}

/**
 * How generated API steps authenticate. NAMES only — env-var keys, never values.
 *   none                       no auth
 *   bearer                     Authorization: Bearer <token_key>
 *   basic                      Authorization: Basic <user_key>:<pass_key>
 *   api-key                    the key in <token_key>, sent as header <header> (default x-api-key) or query param <query>
 *   oauth2-client-credentials  POST <token_url | token_url_key> with <client_id_key>/<client_secret_key> [scope] → bearer token, fetched once per worker
 *   headers                    any set of headers: { "X-Tenant": "TENANT_ID", … } (header → env key)
 *   session                    reuse the signed-in browser's cookies (page.request) — hybrid tests
 */
export interface ApiAuth {
  kind: "none" | "bearer" | "basic" | "api-key" | "oauth2-client-credentials" | "headers" | "session" | "header";
  token_key?: string;
  user_key?: string;
  pass_key?: string;
  header?: string;
  query?: string;
  token_url?: string;
  token_url_key?: string;
  client_id_key?: string;
  client_secret_key?: string;
  scope?: string;
  headers?: Record<string, string>;
}

/** How generated API steps reach the service. NAMES only — env-var keys, never values. */
export interface ApiConfig {
  /** OpenAPI / Swagger / Postman file(s) the writer grounds endpoints in */
  spec?: string | string[];
  /** env var holding the API base URL, when it differs from the UI's baseURL */
  base_url_key?: string;
  auth?: ApiAuth;
}

export interface ProductConfig {
  /**
   * Where the files that upload steps use are kept: a folder in the automation
   * repo (relative to it), committed with the tests. Default "test-data/files".
   * Absolute paths and ${VAR} also work, for files that cannot live in a repo.
   */
  files_dir?: string;
  api?: ApiConfig;
  /** how the app signs in — stages of fields and value-source NAMES, or mode "none" (auth.ts) */
  login?: import("./auth.ts").LoginConfig;
  kb_repo?: string;
  kb_format?: KbFormat;
  automation_repo?: string;
  /** Legacy spelling of `automation_repo`. */
  target_repo?: string;
  /** Script generation refuses anything else. */
  framework?: "playwright-ts";
  note?: string;
  base_branch?: string | null;
  sheet?: SheetProfile;
  credentials?: CredentialRef;
}

export interface AiLensConfig {
  products: Record<string, ProductConfig>;
  known_git_hosts?: Record<string, "github" | "gitlab">;
  defaults?: {
    max_minutes_per_tc?: number;
    mutation?: boolean;
    emit_locators?: boolean;
    /** TCs per explorer subagent (default 3): later requests in a chunk carry the earlier TCs' observations. */
    chunk_size?: number;
    /** Browser calls the explorer may spend per TC (default 25) — each is a model request. */
    call_budget_per_tc?: number;
    live_walk?: { enabled?: boolean };
    base_branch?: string | null;
    branch_prefix?: string;
    pr?: { auto_create?: boolean };
  };
}

// ── exploration verdicts (tc-explorer) ─────────────────────────────────────

/**
 * The closed verdict set. `blocked` means the PRODUCT stopped the walk;
 * `not-run` means AI Lens did. The split is decided by the observation test:
 * did the walk see even one screen of the live product?
 */
export type Verdict = "correct" | "incorrect" | "blocked" | "not-run";

export type BlockedCause =
  | "entitlement"
  | "test-data"
  | "environment"
  | "session"
  | "timebox";

export type NotRunCause = "permission" | "credentials" | "config" | "agent-error";

export type Cause = BlockedCause | NotRunCause;

/** One row of the exploration report CSV. */
export interface TcVerdict {
  id: string;
  verdict: Verdict;
  cause?: Cause;
  reason: string;
  remarks?: string;
  /** Records the walk created and must be accounted for. */
  ai_lens_data?: string;
}

// ── test results (summarize-results.ts) ────────────────────────────────────

export type TestStatus = "passed" | "failed" | "skipped";

/** A verification point whose recorded value did not match. */
export interface VpFailure {
  name: string;
  expected: string;
  actual: string;
}

export interface VpSummary {
  passed: number;
  failed: VpFailure[];
  /** VP names the run expected but the helper never recorded. */
  not_found: string[];
}

export interface TestSummary {
  name: string;
  tcid: string | null;
  file: string | null;
  /** `failed` when the runner failed it OR any verification point failed. */
  status: TestStatus;
  runner_status: TestStatus;
  error: string | null;
  vp: VpSummary;
}

export interface ResultSummary {
  totals: Record<string, number>;
  tests: TestSummary[];
}

// ── page-object reuse index (build-pageobject-index.ts) ───────────────────

export type RecordKind =
  | "class"
  | "field"
  | "method"
  | "getter"
  | "locator"
  | "function"
  | "fixture";

/** Logical layer derived from the path — not a directory name (reuse rule). */
export type Layer = "pages" | "fixtures" | "utils" | "other";

/**
 * One indexed declaration. The index is a flat list rather than a nested tree
 * so a lookup is a single scan, whatever the caller is looking for.
 */
export interface IndexRecord {
  kind: RecordKind;
  name: string;
  /** Owning class, or null for a top-level declaration. */
  class: string | null;
  /** Lowercased `class.name` — the case-insensitive lookup key. */
  key: string;
  file: string;
  line: number;
  layer: Layer;
  visibility?: "public" | "private" | "protected";
  type?: string | null;
  locator_like?: boolean;
  init?: string;
  args?: string[];
  /** How many calls the method body makes. */
  steps?: number;
  /** Hash of the call sequence + fields touched — spots semantic duplicates. */
  action_hash?: string;
  keys?: string[];
}

export interface PageObjectIndex {
  schema: string;
  generated_at: string;
  repo: string;
  roots: string[];
  fingerprint: {
    file_count: number;
    newest_mtime_ms: number;
    git_head: string | null;
  };
  counts: Record<string, number>;
  /** One method name defined in more than one class — Robot's old footgun. */
  duplicates: { key: string; count: number; at: string[] }[];
  /** Different names, identical action hash — the same work written twice. */
  same_actions: { action_hash: string; names: string[] }[];
  records: IndexRecord[];
}
