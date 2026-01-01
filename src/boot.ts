import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

function processIdentity(): string | undefined {
  try {
    const kernel = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync("/proc/self/stat", "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return createHash("sha256").update(`${kernel}:${process.pid}:${start}`).digest("hex").slice(0, 32);
  } catch {
    return undefined;
  }
}

export const bootId = processIdentity() ?? randomUUID();
