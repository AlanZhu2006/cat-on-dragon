import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function runGit(cwd: string, args: string[], timeoutMs = 5000): string | null {
  try {
    return execFileSync("git", ["-c", "safe.directory=*", ...args], {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

export function getGitRoot(cwd: string): string | null {
  const out = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!out) return null;
  const trimmed = out.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

export function createDragonWorktree(
  cwd: string,
  dragonName: string,
  stateDir: string
): { repoRoot: string; worktreePath: string } {
  const repoRoot = getGitRoot(cwd);
  if (!repoRoot) {
    throw new Error(
      `worktree=true requires a Git repository, but "${cwd}" is not inside a Git repo.`
    );
  }
  const safeName = dragonName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
  const hash = crypto
    .createHash("sha256")
    .update(`${repoRoot}:${dragonName}:${Date.now()}`)
    .digest("hex")
    .slice(0, 8);
  const worktreesDir = path.join(stateDir, "worktrees");
  fs.mkdirSync(worktreesDir, { recursive: true });
  const worktreePath = path.join(worktreesDir, `${safeName}-${hash}`);

  execFileSync(
    "git",
    ["-c", "safe.directory=*", "worktree", "add", "--detach", worktreePath, "HEAD"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  return { repoRoot, worktreePath };
}

export function removeDragonWorktree(
  repoRoot: string,
  worktreePath: string
): boolean {
  if (!fs.existsSync(worktreePath)) return false;
  try {
    execFileSync(
      "git",
      ["-c", "safe.directory=*", "worktree", "remove", "--force", worktreePath],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    return true;
  } catch {
    return false;
  }
}
