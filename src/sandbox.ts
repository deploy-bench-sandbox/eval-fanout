import { spawn } from "node:child_process";

export type SandboxResult = { stdout: string; stderr: string; exitCode: number };

export interface Sandbox {
  run(code: string, options: { timeoutMs: number }): Promise<SandboxResult>;
}

const OUTPUT_LIMIT = 1_000_000;

export class LocalProcessSandbox implements Sandbox {
  run(code: string, options: { timeoutMs: number }): Promise<SandboxResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-"], { cwd: process.cwd(), env: process.env });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < OUTPUT_LIMIT) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < OUTPUT_LIMIT) stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) stderr += `\ntimed out after ${options.timeoutMs} ms`;
        resolve({
          stdout: stdout.slice(0, OUTPUT_LIMIT),
          stderr: stderr.slice(0, OUTPUT_LIMIT),
          exitCode: timedOut ? 124 : (code ?? 1),
        });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(code);
    });
  }
}
