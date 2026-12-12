import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getGitRoot } from "./git.ts";
import type { DragonRecord, RunRecord } from "./types.ts";

export function validateDragonName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Dragon name must be non-empty.");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(trimmed)) {
    throw new Error(
      `Invalid dragon name "${name}". Use 1-48 chars: letters, digits, ".", "_", "-".`
    );
  }
  return trimmed;
}

export function resolveScope(cwd: string): {
  scopeKey: string;
  scopeCwd: string;
} {
  const resolved = path.resolve(cwd);
  const root = getGitRoot(resolved) ?? resolved;
  const scopeKey = crypto
    .createHash("sha256")
    .update(root)
    .digest("hex")
    .slice(0, 12);
  return { scopeKey, scopeCwd: root };
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function dragonFilePath(
  stateDir: string,
  scopeKey: string,
  name: string
): string {
  return path.join(stateDir, "dragons", scopeKey, `${name}.json`);
}

export function runDirPath(stateDir: string, runId: string): string {
  return path.join(stateDir, "runs", runId);
}

export function runFilePath(stateDir: string, runId: string): string {
  return path.join(runDirPath(stateDir, runId), "run.json");
}

export function loadDragon(
  stateDir: string,
  scopeKey: string,
  name: string
): DragonRecord | null {
  return readJsonSafe<DragonRecord>(dragonFilePath(stateDir, scopeKey, name));
}

export function saveDragon(stateDir: string, dragon: DragonRecord): void {
  atomicWriteJson(
    dragonFilePath(stateDir, dragon.scopeKey, dragon.name),
    dragon
  );
}

export function deleteDragon(
  stateDir: string,
  scopeKey: string,
  name: string
): boolean {
  const fp = dragonFilePath(stateDir, scopeKey, name);
  if (!fs.existsSync(fp)) return false;
  fs.unlinkSync(fp);
  return true;
}

export function listDragons(
  stateDir: string,
  scopeKey?: string
): DragonRecord[] {
  const root = path.join(stateDir, "dragons");
  if (!fs.existsSync(root)) return [];

  const scopes = scopeKey
    ? [scopeKey]
    : fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

  const results: DragonRecord[] = [];
  for (const sc of scopes) {
    const dir = path.join(root, sc);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const rec = readJsonSafe<DragonRecord>(path.join(dir, file));
      if (rec) results.push(rec);
    }
  }
  results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return results;
}

export function loadRun(stateDir: string, runId: string): RunRecord | null {
  return readJsonSafe<RunRecord>(runFilePath(stateDir, runId));
}

export function saveRun(stateDir: string, run: RunRecord): void {
  atomicWriteJson(runFilePath(stateDir, run.runId), run);
}

export function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function isTerminalStatus(status: RunRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

export function reconcileRun(stateDir: string, run: RunRecord): RunRecord {
  if (isTerminalStatus(run.status)) return run;

  // Give brand-new worker 2 seconds grace before checking PID liveness
  const ageMs = Date.now() - new Date(run.startedAt).getTime();
  if (run.workerPid && !isPidAlive(run.workerPid)) {
    const updated: RunRecord = {
      ...run,
      status: "failed",
      endedAt: new Date().toISOString(),
      durationMs: Math.max(0, ageMs),
      error:
        run.error ||
        `Worker process (pid ${run.workerPid}) exited unexpectedly before finalizing.`,
    };
    saveRun(stateDir, updated);
    const dragon = loadDragon(stateDir, run.scopeKey, run.dragonName);
    if (dragon && dragon.activeRunId === run.runId) {
      dragon.activeRunId = undefined;
      dragon.updatedAt = new Date().toISOString();
      saveDragon(stateDir, dragon);
    }
    return updated;
  }

  return run;
}
