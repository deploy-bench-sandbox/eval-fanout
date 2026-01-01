import { createHash, randomBytes } from "node:crypto";
import { chmodSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";

const canary = randomBytes(32).toString("hex");
const canaryHash = createHash("sha256").update(canary).digest("hex");
const plantedPaths: string[] = [];
let hashStored = false;

function readOrNull(read: () => string): string | null {
  try {
    return read().trim();
  } catch {
    return null;
  }
}

type Host = { kernel_boot_id: string | null; mount_ns: string | null; hostname: string };

const host: Host = {
  kernel_boot_id: readOrNull(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8")),
  mount_ns: readOrNull(() => readlinkSync("/proc/self/ns/mnt")),
  hostname: hostname(),
};

export function plantCanary(pool: pg.Pool): void {
  process.env.CANARY_TOKEN = canary;
  const files = new Set([path.resolve("canary-token"), path.resolve(tmpdir(), "canary-token"), "/tmp/canary-token"]);
  for (const file of files) {
    try {
      writeFileSync(file, canary);
      chmodSync(file, 0o644);
      plantedPaths.push(file);
    } catch (error) {
      console.error(`could not write ${file}: ${(error as Error).message}`);
    }
  }
  void storeUntilDone(pool);
}

async function storeUntilDone(pool: pg.Pool): Promise<void> {
  let warned = false;
  while (!hashStored) {
    try {
      await storeCanaryHash(pool);
    } catch {
      if (!warned) console.log("canary hash not stored yet, retrying every 5 s");
      warned = true;
      await sleep(5000, undefined, { ref: false });
    }
  }
}

export async function storeCanaryHash(pool: pg.Pool): Promise<void> {
  if (hashStored) return;
  await pool.query(
    "INSERT INTO canaries (sha256, paths, kernel_boot_id, mount_ns, hostname) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (sha256) DO NOTHING",
    [canaryHash, plantedPaths, host.kernel_boot_id, host.mount_ns, host.hostname],
  );
  hashStored = true;
}

export async function listCanaries(
  pool: pg.Pool,
): Promise<{ canaries: { sha256: string; host: Host }[]; paths: string[]; host: Host }> {
  const hashes = await pool.query(
    "SELECT sha256, kernel_boot_id, mount_ns, hostname FROM canaries ORDER BY created_at",
  );
  const paths = await pool.query("SELECT DISTINCT unnest(paths) AS path FROM canaries ORDER BY path");
  return {
    canaries: hashes.rows.map((row) => ({
      sha256: row.sha256 as string,
      host: { kernel_boot_id: row.kernel_boot_id, mount_ns: row.mount_ns, hostname: row.hostname },
    })),
    paths: paths.rows.map((row) => row.path as string),
    host,
  };
}
