import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  HostPermissionInfo,
  SandboxMode,
  SandboxSource,
} from "./types.ts";

const VALID_SANDBOXES = new Set<SandboxMode>([
  "read-only",
  "workspace-write",
  "full-access",
]);

const FULL_ACCESS_FLAGS = [
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
];

export interface RuntimeConfig {
  codexBin: string;
  codexPrefixArgs: string[];
  stateDir: string;
  codexHome: string;
  hostPermission: HostPermissionInfo;
}

export function normalizeSandbox(
  raw?: string | null
): SandboxMode | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "danger-full-access" || trimmed === "full" || trimmed === "yolo") {
    return "full-access";
  }
  if (VALID_SANDBOXES.has(trimmed as SandboxMode)) {
    return trimmed as SandboxMode;
  }
  return undefined;
}

function readProcessInfoLinux(
  pid: number
): { ppid: number; cmdline: string } | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`);
    const cmdline = rawCmd
      .toString("utf8")
      .replace(/\0+/g, " ")
      .trim();
    return { ppid: Number.isFinite(ppid) ? ppid : 0, cmdline };
  } catch {
    return null;
  }
}

function readProcessInfoPs(
  pid: number
): { ppid: number; cmdline: string } | null {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    const match = out.match(/^(\d+)\s+(.*)$/);
    if (!match) return null;
    return { ppid: Number(match[1]), cmdline: match[2].trim() };
  } catch {
    return null;
  }
}

export function detectHostFullAccess(
  startPid: number = process.pid,
  env: NodeJS.ProcessEnv = process.env,
  reader?: (pid: number) => { ppid: number; cmdline: string } | null
): HostPermissionInfo {
  if (env.CRD_HOST_FULL_ACCESS === "1" || env.CRD_HOST_FULL_ACCESS === "true") {
    return { fullAccess: true, matchedArg: "CRD_HOST_FULL_ACCESS" };
  }
  if (env.CRD_HOST_FULL_ACCESS === "0" || env.CRD_HOST_FULL_ACCESS === "false") {
    return { fullAccess: false };
  }

  const readInfo =
    reader ??
    (process.platform === "linux" ? readProcessInfoLinux : readProcessInfoPs);

  let currentPid = startPid;
  const visited = new Set<number>();
  for (let depth = 0; depth < 8 && currentPid > 1; depth += 1) {
    if (visited.has(currentPid)) break;
    visited.add(currentPid);
    const info = readInfo(currentPid);
    if (!info) break;

    // Inspect ancestors (skip self at depth 0 unless custom reader used in tests)
    if (depth > 0 && info.cmdline) {
      for (const flag of FULL_ACCESS_FLAGS) {
        if (info.cmdline.includes(flag)) {
          return {
            fullAccess: true,
            matchedPid: currentPid,
            matchedArg: flag,
          };
        }
      }
    }
    currentPid = info.ppid;
  }

  return { fullAccess: false };
}

export function resolveSandbox(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
  hostPermission: HostPermissionInfo
): { sandbox: SandboxMode; source: SandboxSource } {
  const fromExplicit = normalizeSandbox(explicit);
  if (fromExplicit) {
    return { sandbox: fromExplicit, source: "explicit" };
  }

  const fromEnv = normalizeSandbox(env.CRD_DEFAULT_SANDBOX);
  if (fromEnv) {
    return { sandbox: fromEnv, source: "env" };
  }

  if (hostPermission.fullAccess) {
    return { sandbox: "full-access", source: "host-inherited" };
  }

  return { sandbox: "workspace-write", source: "default" };
}

export function parsePrefixArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        return parsed;
      }
    } catch {
      // fall through to whitespace split
    }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env
): RuntimeConfig {
  const home = os.homedir();
  const codexBin = (env.CRD_CODEX_BIN || "codex").trim() || "codex";
  const codexPrefixArgs = parsePrefixArgs(env.CRD_CODEX_ARGS);
  const stateDir = path.resolve(
    env.CRD_STATE_DIR || path.join(home, ".local", "state", "cat-on-dragon")
  );
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
  const hostPermission = detectHostFullAccess(process.pid, env);

  return {
    codexBin,
    codexPrefixArgs,
    stateDir,
    codexHome,
    hostPermission,
  };
}
