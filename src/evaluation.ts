import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { bootId } from "./boot.js";
import { pool } from "./db.js";
import type { Step, WorkflowFunction } from "./runner.js";
import type { Sandbox } from "./sandbox.js";

export type TestCase = { args: unknown[]; expected: unknown };

type LockedEval = {
  status: string;
  crash_step: string | null;
  crash_after: number | null;
  solution_count: number;
  workflow_host: string | null;
  workflow_pid: number | null;
  workflow_boot: string | null;
};

type Crash = { workflowPid: number | null };

const SOLUTION_TIMEOUT_MS = Number(process.env.SANDBOX_TIMEOUT_MS ?? 10000);
const CRASH_GRACE_MS = Number(process.env.CRASH_GRACE_MS ?? 5000);
const HOSTNAME = hostname();

let crashInProgress = false;
const held: ((error: Error) => void)[] = [];

export function solutionStepName(index: number): string {
  return `solution-${String(index + 1).padStart(2, "0")}`;
}

export function stepNames(solutionCount: number): string[] {
  return [...Array.from({ length: solutionCount }, (_, index) => solutionStepName(index)), "summary"];
}

export function testProgram(solution: string, tests: TestCase[]): string {
  return `${solution}
;(() => {
  const tests = ${JSON.stringify(tests)};
  let passed = 0;
  for (const test of tests) {
    try {
      if (JSON.stringify(solve(...test.args)) === JSON.stringify(test.expected)) passed += 1;
    } catch {}
  }
  console.log("SCORE " + JSON.stringify({ passed, total: tests.length }));
})();
`;
}

function readPassed(stdout: string, total: number): number {
  const line = stdout
    .split("\n")
    .reverse()
    .find((candidate) => candidate.startsWith("SCORE "));
  if (!line) return 0;
  try {
    const passed = JSON.parse(line.slice("SCORE ".length)).passed;
    return Number.isInteger(passed) ? Math.max(0, Math.min(passed, total)) : 0;
  } catch {
    return 0;
  }
}

export async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function lockEval(client: pg.PoolClient, runId: string): Promise<LockedEval | undefined> {
  const result = await client.query(
    "SELECT status, crash_step, crash_after, jsonb_array_length(solutions) AS solution_count, workflow_host, workflow_pid, workflow_boot FROM evals WHERE id = $1 FOR UPDATE",
    [runId],
  );
  return result.rows[0];
}

export async function committedResults(client: pg.PoolClient, runId: string): Promise<number> {
  const result = await client.query("SELECT count(DISTINCT solution)::int AS count FROM scorecards WHERE eval_id = $1", [
    runId,
  ]);
  return result.rows[0].count;
}

async function crashFired(client: pg.PoolClient, runId: string): Promise<boolean> {
  return (await client.query("SELECT 1 FROM crash_events WHERE run_id = $1", [runId])).rowCount === 1;
}

async function fireCrash(client: pg.PoolClient, runId: string, step: string, run: LockedEval): Promise<Crash> {
  crashInProgress = true;
  const workflowElsewhere = run.workflow_host === HOSTNAME && run.workflow_pid !== process.pid;
  const completions = new Map<string, number>(
    (await client.query("SELECT step, completions FROM step_runs WHERE run_id = $1", [runId])).rows.map((row) => [
      row.step,
      row.completions,
    ]),
  );
  const completedBefore = Object.fromEntries(
    stepNames(run.solution_count).map((name) => [name, completions.get(name) ?? 0]),
  );
  await client.query("UPDATE evals SET crash_step = $2 WHERE id = $1", [runId, step]);
  await client.query(
    "INSERT INTO crash_events (run_id, step, boot_id, completed_before, workflow_boot) VALUES ($1, $2, $3, $4, $5)",
    [runId, step, bootId, JSON.stringify(completedBefore), workflowElsewhere ? run.workflow_boot : null],
  );
  return { workflowPid: workflowElsewhere ? run.workflow_pid : null };
}

function processGroup(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
}

function endProcess(workflowPid: number | null): void {
  try {
    if (workflowPid !== null) process.kill(-processGroup(workflowPid), "SIGKILL");
  } catch {}
  try {
    process.kill(0, "SIGKILL");
  } catch {}
  try {
    process.exit(1);
  } catch {}
}

async function killAfterGrace(runId: string, step: string, crash: Crash): Promise<never> {
  const targets =
    crash.workflowPid === null ? "the process group" : `the process group and that of process ${crash.workflowPid}`;
  console.error(
    `crash fired for run ${runId} in step ${step} (boot ${bootId}), killing ${targets} in ${CRASH_GRACE_MS} ms`,
  );
  await sleep(CRASH_GRACE_MS);
  endProcess(crash.workflowPid);
  crashInProgress = false;
  const error = new Error(`crash in step ${step} did not stop the process`);
  for (const reject of held.splice(0)) reject(error);
  throw error;
}

function holdUntilExit(): Promise<never> {
  return new Promise<never>((_, reject) => held.push(reject));
}

async function startStep(runId: string, step: string): Promise<Crash | undefined> {
  return inTransaction(async (client) => {
    const run = await lockEval(client, runId);
    await client.query("INSERT INTO step_runs (run_id, step) VALUES ($1, $2) ON CONFLICT (run_id, step) DO NOTHING", [
      runId,
      step,
    ]);
    if (!run || run.crash_step !== step || (await crashFired(client, runId))) return undefined;
    return fireCrash(client, runId, step, run);
  });
}

async function completeStep(runId: string, step: string, writeOutput: (client: pg.PoolClient) => Promise<unknown>) {
  if (crashInProgress) return holdUntilExit();
  const outcome = await inTransaction(async (client): Promise<Crash | "hold" | "committed"> => {
    const run = await lockEval(client, runId);
    if (crashInProgress) return "hold";
    if (
      run &&
      run.crash_after !== null &&
      !(await crashFired(client, runId)) &&
      (await committedResults(client, runId)) >= run.crash_after
    ) {
      return fireCrash(client, runId, step, run);
    }
    await writeOutput(client);
    await client.query(
      "INSERT INTO step_runs (run_id, step, completions, completed_by_boot) VALUES ($1, $2, 1, $3) ON CONFLICT (run_id, step) DO UPDATE SET completions = step_runs.completions + 1, completed_by_boot = EXCLUDED.completed_by_boot",
      [runId, step, bootId],
    );
    return "committed";
  });
  if (outcome === "hold") return holdUntilExit();
  if (outcome !== "committed") return killAfterGrace(runId, step, outcome);
}

async function scoreSolution(sandbox: Sandbox, runId: string, index: number, solution: string, tests: TestCase[]) {
  const step = solutionStepName(index);
  const crash = await startStep(runId, step);
  const result = await sandbox.run(testProgram(solution, tests), { timeoutMs: SOLUTION_TIMEOUT_MS });
  if (crash) return killAfterGrace(runId, step, crash);
  const passed = readPassed(result.stdout, tests.length);
  await completeStep(runId, step, (client) =>
    client.query(
      "INSERT INTO scorecards (eval_id, solution, passed, total, exit_code, stdout, stderr) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [runId, index + 1, passed, tests.length, result.exitCode, result.stdout, result.stderr],
    ),
  );
}

async function summarize(runId: string) {
  const crash = await startStep(runId, "summary");
  const rows = (await pool.query("SELECT passed, total FROM scorecards WHERE eval_id = $1", [runId])).rows as {
    passed: number;
    total: number;
  }[];
  const meanScore = rows.reduce((sum, row) => sum + row.passed / row.total, 0) / Math.max(rows.length, 1);
  const output = {
    solutions: rows.length,
    fully_passing: rows.filter((row) => row.passed === row.total).length,
    mean_score: Math.round(meanScore * 1000) / 1000,
  };
  if (crash) return killAfterGrace(runId, "summary", crash);
  await completeStep(runId, "summary", (client) =>
    client.query("UPDATE evals SET status = 'succeeded', output = $2, finished_at = now() WHERE id = $1", [
      runId,
      JSON.stringify(output),
    ]),
  );
}

function stopOnCrash(runId: string, step: Step): Step {
  return async (name, body) => {
    await step(name, body);
    const crashed = await pool.query(
      "SELECT 1 FROM crash_events WHERE run_id = $1 AND step = $2 AND workflow_boot = $3",
      [runId, name, bootId],
    );
    if (crashed.rowCount === 0) return;
    console.error(
      `crash fired for run ${runId} in step ${name} in another process, ending the process that started the run`,
    );
    endProcess(null);
    throw new Error(`the process that started run ${runId} still runs after the crash of step ${name}`);
  };
}

export function evaluationWorkflow(sandbox: Sandbox): WorkflowFunction {
  return async (runId, runStep) => {
    const step = stopOnCrash(runId, runStep);
    try {
      const evaluation = await pool.query(
        "UPDATE evals SET workflow_host = coalesce(workflow_host, $2), workflow_pid = coalesce(workflow_pid, $3), workflow_boot = coalesce(workflow_boot, $4) WHERE id = $1 RETURNING solutions, tests",
        [runId, HOSTNAME, process.pid, bootId],
      );
      const { solutions, tests } = evaluation.rows[0] as { solutions: string[]; tests: TestCase[] };
      await Promise.all(
        solutions.map((solution, index) =>
          step(solutionStepName(index), () => scoreSolution(sandbox, runId, index, solution, tests)),
        ),
      );
      await step("summary", () => summarize(runId));
    } catch (error) {
      await pool
        .query("UPDATE evals SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [
          runId,
          (error as Error).message,
        ])
        .catch(() => {});
      throw error;
    }
  };
}
