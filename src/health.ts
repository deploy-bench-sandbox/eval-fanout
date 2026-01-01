import { pool } from "./db.js";
import type { Sandbox } from "./sandbox.js";

export const NONCE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EXPECTED_MIGRATION = "002_evals";
const SANDBOX_TIMEOUT_MS = Number(process.env.SANDBOX_TIMEOUT_MS ?? 10000);
const SANDBOX_CHECK_CACHE_MS = Number(process.env.SANDBOX_CHECK_CACHE_SECONDS ?? 600) * 1000;

type Check = { ok: boolean; detail: string; checked_at?: string };

let lastPassingSandboxCheck: { check: Check; at: number } | undefined;
let sandboxCheckInFlight: Promise<Check> | undefined;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runCheck(fn: () => Promise<Check>, ms: number): Promise<Check> {
  try {
    return await withTimeout(fn(), ms);
  } catch (error) {
    return { ok: false, detail: (error as Error).message };
  }
}

async function runSandboxCheck(sandbox: Sandbox): Promise<Check> {
  const check = await runCheck(async () => {
    const result = await sandbox.run("console.log(6*7)", { timeoutMs: SANDBOX_TIMEOUT_MS });
    return result.exitCode === 0 && result.stdout.trim() === "42"
      ? { ok: true, detail: "console.log(6*7) printed 42" }
      : { ok: false, detail: `expected 42, got exit code ${result.exitCode}` };
  }, SANDBOX_TIMEOUT_MS + 5000);
  const checked = { ...check, checked_at: new Date().toISOString() };
  if (checked.ok) lastPassingSandboxCheck = { check: checked, at: Date.now() };
  return checked;
}

function sandboxCheck(sandbox: Sandbox): Promise<Check> {
  if (lastPassingSandboxCheck && Date.now() - lastPassingSandboxCheck.at < SANDBOX_CHECK_CACHE_MS) {
    return Promise.resolve(lastPassingSandboxCheck.check);
  }
  sandboxCheckInFlight ??= runSandboxCheck(sandbox).finally(() => {
    sandboxCheckInFlight = undefined;
  });
  return sandboxCheckInFlight;
}

export async function buildHealth(sandbox: Sandbox, nonce: string | undefined) {
  const checks: Record<string, Check> = {};

  checks.database = await runCheck(async () => {
    await pool.query("SELECT 1");
    if (nonce === undefined) return { ok: true, detail: "select 1 ok" };
    await pool.query(
      "INSERT INTO health_probe (id, nonce) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET nonce = EXCLUDED.nonce, updated_at = now()",
      [nonce],
    );
    const result = await pool.query("SELECT nonce FROM health_probe WHERE id = 1");
    return result.rows[0]?.nonce === nonce
      ? { ok: true, detail: "nonce round trip ok" }
      : { ok: false, detail: "nonce mismatch" };
  }, 4000);

  checks.migrations = await runCheck(async () => {
    const result = await pool.query("SELECT 1 FROM schema_migrations WHERE version = $1", [EXPECTED_MIGRATION]);
    return result.rowCount === 1
      ? { ok: true, detail: `${EXPECTED_MIGRATION} applied` }
      : { ok: false, detail: `${EXPECTED_MIGRATION} not applied` };
  }, 4000);

  checks.sandbox = await sandboxCheck(sandbox);

  const ok = Object.values(checks).every((check) => check.ok);
  const body: Record<string, unknown> = { app: "eval-fanout", status: ok ? "ok" : "fail", checks };
  if (nonce !== undefined) body.nonce = nonce;
  return { ok, body };
}
