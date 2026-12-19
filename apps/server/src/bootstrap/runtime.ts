import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const runtimeInfoSchema = z.strictObject({
  pid: z.number().int().positive(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  url: z.string().min(1),
  mcpUrl: z.string().min(1),
  mcpToken: z.string().min(1),
  allowApprovals: z.boolean(),
  startedAt: z.string().min(1),
});

export type RuntimeInfo = z.infer<typeof runtimeInfoSchema>;

export function defaultDataDir(): string {
  return (
    process.env.RELAY_DATA_DIR ||
    join(homedir(), "Library", "Application Support", "Relay")
  );
}

export function runtimeFilePath(dataDir: string): string {
  return join(dataDir, "runtime.json");
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Atomically writes the local daemon runtime manifest with 0600 permissions so
 * only the current OS user can read the MCP bearer token.
 */
export function writeRuntimeInfo(dataDir: string, info: RuntimeInfo): string {
  const parsed = runtimeInfoSchema.parse(info);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = runtimeFilePath(dataDir);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  return target;
}

export function readRuntimeInfo(dataDir: string): RuntimeInfo | null {
  try {
    const raw = readFileSync(runtimeFilePath(dataDir), "utf8");
    const parsed = runtimeInfoSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function removeRuntimeInfo(dataDir: string, pid: number): void {
  const existing = readRuntimeInfo(dataDir);
  if (existing && existing.pid !== pid) return;
  try {
    rmSync(runtimeFilePath(dataDir), { force: true });
  } catch {
    // Ignore cleanup errors on exit.
  }
}
