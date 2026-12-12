import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface GitSnapshot {
  isGitRepo: boolean;
  head?: string;
  porcelainLines: string[];
}

export interface GitDiffSummary {
  isGitRepo: boolean;
  changedFiles: number;
  diffStat: string;
}

function runGit(cwd: string, args: string[], timeoutMs = 5000): string | null {
  try {
    return execFileSync("git", args, {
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

export function captureGitSnapshot(cwd: string): GitSnapshot {
  const root = getGitRoot(cwd);
  if (!root) {
    return { isGitRepo: false, porcelainLines: [] };
  }
  const head = runGit(cwd, ["rev-parse", "HEAD"])?.trim() || undefined;
  const status = runGit(cwd, ["status", "--porcelain=v1", "-uall"]) || "";
  const porcelainLines = status
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  return { isGitRepo: true, head, porcelainLines };
}

export function computeGitDiffSummary(
  cwd: string,
  preSnapshot?: GitSnapshot
): GitDiffSummary {
  const root = getGitRoot(cwd);
  if (!root) {
    return { isGitRepo: false, changedFiles: 0, diffStat: "" };
  }

  const statusOut = runGit(cwd, ["status", "--porcelain=v1", "-uall"]) || "";
  const statusLines = statusOut
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);

  const untracked = statusLines
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3));

  const currentHead = runGit(cwd, ["rev-parse", "HEAD"])?.trim();
  let statText = "";

  if (preSnapshot?.head && currentHead && preSnapshot.head !== currentHead) {
    // Include commits created during this run plus any remaining working tree changes
    statText = (runGit(cwd, ["diff", "--stat", preSnapshot.head]) || "").trim();
  } else {
    statText = (runGit(cwd, ["diff", "--stat", "HEAD"]) || "").trim();
    if (!statText) {
      statText = (runGit(cwd, ["diff", "--stat"]) || "").trim();
    }
  }

  const lines: string[] = [];
  if (statText) {
    const statLines = statText.split("\n");
    if (statLines.length > 18) {
      lines.push(...statLines.slice(0, 15));
      lines.push(`... (${statLines.length - 16} more files)`);
      lines.push(statLines[statLines.length - 1]);
    } else {
      lines.push(...statLines);
    }
  }

  if (untracked.length > 0) {
    const shown = untracked.slice(0, 8);
    lines.push(
      `Untracked (${untracked.length}): ${shown.join(", ")}${
        untracked.length > 8 ? ", ..." : ""
      }`
    );
  }

  // Count distinct changed files (tracked diff + untracked, or committed diff)
  let changedFiles = statusLines.length;
  if (preSnapshot?.head && currentHead && preSnapshot.head !== currentHead) {
    const nameOnly =
      runGit(cwd, ["diff", "--name-only", preSnapshot.head]) || "";
    const committedSet = new Set(
      nameOnly
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
    );
    for (const u of untracked) committedSet.add(u);
    changedFiles = committedSet.size;
  }

  return {
    isGitRepo: true,
    changedFiles,
    diffStat: lines.join("\n").trim(),
  };
}

export function getFullGitDiff(cwd: string, maxChars = 16000): string {
  const root = getGitRoot(cwd);
  if (!root) return "(not a git repository)";
  const diff = (runGit(cwd, ["diff", "HEAD"]) || runGit(cwd, ["diff"]) || "").trim();
  if (!diff) return "(no tracked diff against HEAD)";
  if (diff.length <= maxChars) return diff;
  return `${diff.slice(0, maxChars)}\n... [truncated ${diff.length - maxChars} chars]`;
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

  execFileSync("git", ["worktree", "add", "--detach", worktreePath, "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return { repoRoot, worktreePath };
}

export function removeDragonWorktree(
  repoRoot: string,
  worktreePath: string
): boolean {
  if (!fs.existsSync(worktreePath)) return false;
  try {
    execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}
