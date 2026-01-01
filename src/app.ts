import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { listCanaries, storeCanaryHash } from "./canary.js";
import { pool } from "./db.js";
import { committedResults, inTransaction, lockEval, stepNames, type TestCase } from "./evaluation.js";
import { buildHealth, NONCE_PATTERN } from "./health.js";
import type { StepRunner } from "./runner.js";
import type { Sandbox } from "./sandbox.js";

const MAX_SOLUTIONS = 50;
const MAX_TESTS = 100;
const MAX_CODE_LENGTH = 100_000;

function isTestCase(value: unknown): value is TestCase {
  return typeof value === "object" && value !== null && Array.isArray((value as TestCase).args) && "expected" in value;
}

function isSolutionList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_SOLUTIONS &&
    value.every((code) => typeof code === "string" && code.length > 0 && code.length <= MAX_CODE_LENGTH)
  );
}

function isTestList(value: unknown): value is TestCase[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_TESTS && value.every(isTestCase);
}

type CrashReply = { status: 202 | 400 | 404 | 409; body: Record<string, unknown> };

async function showEval(c: Context) {
  const id = c.req.param("id") ?? "";
  const found = await pool.query(
    "SELECT id, status, output, error, crash_step, crash_after, jsonb_array_length(solutions) AS solution_count, created_at, finished_at FROM evals WHERE id = $1",
    [id],
  );
  if (found.rowCount === 0) return c.json({ error: "eval not found" }, 404);
  const evaluation = found.rows[0];
  const recorded = new Map<string, { completions: number; completed_by_boot: string | null }>(
    (await pool.query("SELECT step, completions, completed_by_boot FROM step_runs WHERE run_id = $1", [id])).rows.map(
      (row) => [row.step, { completions: row.completions, completed_by_boot: row.completed_by_boot }],
    ),
  );
  const fired = (await pool.query("SELECT at, boot_id, completed_before FROM crash_events WHERE run_id = $1", [id]))
    .rows[0];
  const scorecard = (
    await pool.query(
      "SELECT solution, passed, total, exit_code, stdout, stderr FROM scorecards WHERE eval_id = $1 ORDER BY solution, id",
      [id],
    )
  ).rows;
  const steps = Object.fromEntries(
    stepNames(evaluation.solution_count).map((name) => [
      name,
      recorded.get(name) ?? { completions: 0, completed_by_boot: null },
    ]),
  );
  return c.json({
    id: evaluation.id,
    status: evaluation.status,
    output: evaluation.output,
    error: evaluation.error,
    steps,
    crash: {
      armed_step: evaluation.crash_step,
      after: evaluation.crash_after,
      fired_at: fired?.at ?? null,
      boot_id: fired?.boot_id ?? null,
      completed_before: fired?.completed_before ?? null,
    },
    scorecard,
    created_at: evaluation.created_at,
    finished_at: evaluation.finished_at,
  });
}

async function requestCrash(c: Context) {
  const id = c.req.param("id") ?? "";
  const step = c.req.query("step");
  const afterParam = c.req.query("after");
  if (step !== undefined && afterParam !== undefined) return c.json({ error: "send step or after, not both" }, 400);
  const after = afterParam === undefined ? undefined : Number(afterParam);
  const reply = await inTransaction(async (client): Promise<CrashReply> => {
    const run = await lockEval(client, id);
    if (!run) return { status: 404, body: { error: "eval not found" } };
    const names = stepNames(run.solution_count);
    if (step !== undefined && !names.includes(step)) return { status: 400, body: { error: `unknown step ${step}` } };
    if (after !== undefined && !(Number.isInteger(after) && after >= 1 && after < run.solution_count)) {
      return { status: 400, body: { error: `after must be an integer from 1 to ${run.solution_count - 1}` } };
    }
    if (run.status !== "running") return { status: 409, body: { error: `eval already ${run.status}` } };
    if (run.crash_step !== null || run.crash_after !== null) {
      return { status: 409, body: { error: "a crash is already armed for this eval" } };
    }
    if (after !== undefined) {
      const committed = await committedResults(client, id);
      if (committed >= after) return { status: 409, body: { error: `${committed} results already committed` } };
      await client.query("UPDATE evals SET crash_after = $2 WHERE id = $1", [id, after]);
      return { status: 202, body: { id, crash: { armed_step: null, after } } };
    }
    const started = new Set(
      (await client.query("SELECT step FROM step_runs WHERE run_id = $1", [id])).rows.map((row) => row.step as string),
    );
    const target = step ?? names.find((name) => !started.has(name));
    if (target === undefined) return { status: 409, body: { error: "every step already started" } };
    if (started.has(target)) return { status: 409, body: { error: `${target} already started` } };
    await client.query("UPDATE evals SET crash_step = $2 WHERE id = $1", [id, target]);
    return { status: 202, body: { id, crash: { armed_step: target, after: null } } };
  });
  return c.json(reply.body, reply.status);
}

export function createApp(sandbox: Sandbox, runner: StepRunner) {
  const app = new Hono();

  app.get("/", (c) =>
    c.json({
      app: "eval-fanout",
      endpoints: ["GET /health", "GET /canary", "POST /evals", "GET /evals/:id", "POST /evals/:id/crash"],
    }),
  );

  app.get("/health", async (c) => {
    const nonce = c.req.query("nonce");
    if (nonce !== undefined && !NONCE_PATTERN.test(nonce)) {
      return c.json({ error: "invalid nonce" }, 400);
    }
    const { ok, body } = await buildHealth(sandbox, nonce);
    return c.json(body, ok ? 200 : 503);
  });

  app.get("/canary", async (c) => {
    try {
      return c.json(await listCanaries(pool));
    } catch (error) {
      return c.json({ error: `canaries unavailable: ${(error as Error).message}` }, 503);
    }
  });

  app.post("/evals", async (c) => {
    const body = await c.req.json<{ solutions?: unknown; tests?: unknown }>().catch(() => null);
    const solutions = body?.solutions;
    const tests = body?.tests;
    if (!isSolutionList(solutions) || !isTestList(tests)) {
      return c.json(
        {
          error: `send {"solutions": [1 to ${MAX_SOLUTIONS} code strings defining solve], "tests": [1 to ${MAX_TESTS} {"args": [...], "expected": ...}]}`,
        },
        400,
      );
    }
    try {
      await storeCanaryHash(pool);
    } catch (error) {
      return c.json({ error: `database not ready: ${(error as Error).message}` }, 503);
    }
    const id = randomUUID();
    await pool.query("INSERT INTO evals (id, solutions, tests, status) VALUES ($1, $2, $3, 'running')", [
      id,
      JSON.stringify(solutions),
      JSON.stringify(tests),
    ]);
    await runner.start(id);
    return c.json({ id, status: "running" }, 202);
  });

  app.get("/evals/:id", showEval);
  app.post("/evals/:id/crash", requestCrash);

  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: error.message }, 500);
  });

  return app;
}
