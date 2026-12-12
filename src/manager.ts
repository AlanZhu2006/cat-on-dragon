import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadRuntimeConfig, resolveSandbox, type RuntimeConfig } from "./config.ts";
import {
  createDragonWorktree,
  getFullGitDiff,
  removeDragonWorktree,
} from "./git.ts";
import {
  atomicWriteJson,
  deleteDragon,
  isPidAlive,
  isTerminalStatus,
  listDragons,
  loadDragon,
  loadRun,
  reconcileRun,
  resolveScope,
  runDirPath,
  saveDragon,
  saveRun,
  validateDragonName,
} from "./registry.ts";
import { inspectNativeRollout } from "./rollout.ts";
import type {
  DragonRecord,
  ReasoningEffort,
  RunRecord,
  SandboxMode,
  WorkerSpec,
} from "./types.ts";

export interface DragonRunInput {
  name: string;
  prompt: string;
  cwd?: string;
  fresh?: boolean;
  resumeThreadId?: string;
  sandbox?: SandboxMode | string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  worktree?: boolean;
  extraArgs?: string[];
}

export interface DragonWaitInput {
  names: string[];
  cwd?: string;
  mode?: "all" | "any";
  timeoutSeconds?: number;
  maxOutputChars?: number;
  toolSummary?: string;
}

export interface DragonStatusInput {
  name?: string;
  cwd?: string;
  allWorkspaces?: boolean;
  includeDiff?: boolean;
  maxOutputChars?: number;
}

export interface DragonStopInput {
  name: string;
  cwd?: string;
  remove?: boolean;
  cleanupWorktree?: boolean;
}

export interface ProgressCallback {
  (message: string, progress: number, total?: number): void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s}s`;
}

function formatTokens(n?: number): string {
  if (n === undefined || n === null) return "n/a";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function computeIdleSeconds(run: RunRecord): number {
  const ref = run.lastEventAt || run.startedAt;
  return Math.max(0, Math.round((Date.now() - new Date(ref).getTime()) / 1000));
}

export function formatRunReport(
  dragon: DragonRecord,
  run: RunRecord,
  maxOutputChars = 12000
): string {
  const elapsed =
    run.durationMs !== undefined
      ? formatDuration(run.durationMs)
      : formatDuration(Date.now() - new Date(run.startedAt).getTime());

  const lines: string[] = [
    `## 🐉 ${dragon.name} — ${run.status.toUpperCase()}`,
    `- **Facts**: exit=${run.exitCode ?? "—"} | duration=${elapsed} | steps=${run.stepCount} | sandbox=${run.sandbox} (${run.sandboxSource}) | session=${run.sessionMode}`,
    `- **Context**: tokens=${formatTokens(run.contextTokens)} (cached=${formatTokens(run.cachedInputTokens)}, out=${formatTokens(run.outputTokens)}) | compactions=${run.compactions}`,
    `- **Workspace**: \`${run.cwd}\`${run.changedFiles !== undefined ? ` | changedFiles=${run.changedFiles}` : ""}`,
  ];

  if (run.threadId) {
    lines.push(
      `- **Thread**: \`${run.threadId}\` (resume: \`codex resume ${run.threadId}\`)`
    );
  }
  lines.push(`- **Logs**: \`${run.eventsPath}\``);

  if (run.diffStat) {
    lines.push("", "### Diff Summary", "```text", run.diffStat, "```");
  }

  if (run.error) {
    lines.push("", "### Error", run.error);
  }

  if (run.lastAgentMessage) {
    let body = run.lastAgentMessage.trim();
    if (body.length > maxOutputChars) {
      body = `${body.slice(0, maxOutputChars)}\n\n... [truncated ${body.length - maxOutputChars} chars; full output at ${run.outputPath}]`;
    }
    lines.push("", "### Dragon Reply", body);
  } else if (run.status === "completed") {
    lines.push("", "### Dragon Reply", "(empty final message; check logs)");
  }

  return lines.join("\n");
}

export class DragonManager {
  readonly config: RuntimeConfig;
  readonly workerEntryPath: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(options?: {
    config?: RuntimeConfig;
    workerEntryPath?: string;
    env?: NodeJS.ProcessEnv;
  }) {
    this.env = options?.env ?? process.env;
    this.config = options?.config ?? loadRuntimeConfig(this.env);
    this.workerEntryPath =
      options?.workerEntryPath ?? path.join(__dirname, "worker.cjs");
  }

  private enrichLiveMetrics(run: RunRecord): RunRecord {
    if (isTerminalStatus(run.status) || !run.threadId) {
      return run;
    }
    const live = inspectNativeRollout(run.threadId, this.config.codexHome);
    if (!live) return run;
    return {
      ...run,
      compactions: Math.max(run.compactions, live.compactions),
      contextTokens: live.contextTokens ?? run.contextTokens,
      cachedInputTokens: live.cachedInputTokens ?? run.cachedInputTokens,
      outputTokens: live.outputTokens ?? run.outputTokens,
    };
  }

  private resolveTargetDragon(
    name: string,
    cwd?: string
  ): { scopeKey: string; scopeCwd: string; dragon: DragonRecord | null } {
    const cleanName = validateDragonName(name);
    const baseCwd = path.resolve(cwd || process.cwd());
    const { scopeKey, scopeCwd } = resolveScope(baseCwd);
    const direct = loadDragon(this.config.stateDir, scopeKey, cleanName);
    if (direct) {
      return { scopeKey, scopeCwd, dragon: direct };
    }
    // If cwd was omitted and dragon isn't in process.cwd(), check if unique across all workspaces
    if (!cwd) {
      const allMatches = listDragons(this.config.stateDir).filter(
        (d) => d.name === cleanName
      );
      if (allMatches.length === 1) {
        return {
          scopeKey: allMatches[0].scopeKey,
          scopeCwd: allMatches[0].scopeCwd,
          dragon: allMatches[0],
        };
      }
    }
    return { scopeKey, scopeCwd, dragon: null };
  }

  dragonRun(input: DragonRunInput): {
    text: string;
    dragon: DragonRecord;
    run: RunRecord;
  } {
    const name = validateDragonName(input.name);
    const prompt = (input.prompt || "").trim();
    if (!prompt) {
      throw new Error("prompt must be non-empty.");
    }

    const baseCwd = path.resolve(input.cwd || process.cwd());
    if (!fs.existsSync(baseCwd) || !fs.statSync(baseCwd).isDirectory()) {
      throw new Error(`cwd does not exist or is not a directory: ${baseCwd}`);
    }

    const { scopeKey, scopeCwd } = resolveScope(baseCwd);
    const nowIso = new Date().toISOString();

    let dragon = loadDragon(this.config.stateDir, scopeKey, name);

    // Physical safety invariant ONLY: never corrupt one threadId with concurrent runs
    if (dragon?.activeRunId) {
      const existingRun = loadRun(this.config.stateDir, dragon.activeRunId);
      if (existingRun) {
        const reconciled = reconcileRun(this.config.stateDir, existingRun);
        if (!isTerminalStatus(reconciled.status)) {
          throw new Error(
            `Dragon "${name}" is already running (runId=${reconciled.runId}, step=${reconciled.stepCount}, lastEvent=${reconciled.lastEvent || "starting"}). Wait with dragon_wait or stop it with dragon_stop first.`
          );
        }
        // Re-read after reconcile cleared activeRunId
        dragon = loadDragon(this.config.stateDir, scopeKey, name);
      }
    }

    const { sandbox, source: sandboxSource } = resolveSandbox(
      input.sandbox,
      this.env,
      this.config.hostPermission
    );

    let sessionMode: RunRecord["sessionMode"] = "new";
    let resumeThreadId: string | undefined = input.resumeThreadId?.trim() || undefined;

    if (!dragon) {
      let effectiveCwd = baseCwd;
      let worktreePath: string | undefined;
      let repoRoot: string | undefined;

      if (input.worktree) {
        const wt = createDragonWorktree(baseCwd, name, this.config.stateDir);
        effectiveCwd = wt.worktreePath;
        worktreePath = wt.worktreePath;
        repoRoot = wt.repoRoot;
      }

      dragon = {
        name,
        scopeKey,
        scopeCwd,
        cwd: effectiveCwd,
        worktreePath,
        repoRoot,
        threadId: resumeThreadId,
        history: [],
        lastSandbox: sandbox,
        lastModel: input.model,
        lastReasoningEffort: input.reasoningEffort,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      sessionMode = resumeThreadId ? "resume" : "new";
    } else if (resumeThreadId) {
      if (dragon.threadId && dragon.threadId !== resumeThreadId) {
        dragon.history.push({
          threadId: dragon.threadId,
          archivedAt: nowIso,
          reason: "fresh",
          lastRunId: dragon.lastRunId,
        });
        if (dragon.history.length > 20) {
          dragon.history = dragon.history.slice(-20);
        }
      }
      dragon.threadId = resumeThreadId;
      if (input.cwd && !dragon.worktreePath) {
        dragon.cwd = baseCwd;
      }
      dragon.lastSandbox = sandbox;
      if (input.model !== undefined) dragon.lastModel = input.model;
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
      sessionMode = "resume";
    } else if (input.fresh) {
      if (dragon.threadId) {
        dragon.history.push({
          threadId: dragon.threadId,
          archivedAt: nowIso,
          reason: "fresh",
          lastRunId: dragon.lastRunId,
        });
        if (dragon.history.length > 20) {
          dragon.history = dragon.history.slice(-20);
        }
        dragon.threadId = undefined;
      }
      if (input.cwd && !dragon.worktreePath) {
        dragon.cwd = baseCwd;
      }
      dragon.lastSandbox = sandbox;
      if (input.model !== undefined) dragon.lastModel = input.model;
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
      sessionMode = "fresh";
    } else {
      // Resume existing thread if present; otherwise fresh start under existing dragon
      if (dragon.threadId) {
        resumeThreadId = dragon.threadId;
        sessionMode = "resume";
      } else {
        sessionMode = "new";
      }
      dragon.lastSandbox = sandbox;
      if (input.model !== undefined) dragon.lastModel = input.model;
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
    }

    // Non-blocking informational note if another dragon is active in the exact same cwd
    const peerNotes: string[] = [];
    for (const peer of listDragons(this.config.stateDir, scopeKey)) {
      if (peer.name !== name && peer.activeRunId && peer.cwd === dragon.cwd) {
        const peerRun = loadRun(this.config.stateDir, peer.activeRunId);
        if (peerRun && !isTerminalStatus(reconcileRun(this.config.stateDir, peerRun).status)) {
          peerNotes.push(peer.name);
        }
      }
    }

    const runId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const rDir = runDirPath(this.config.stateDir, runId);
    fs.mkdirSync(rDir, { recursive: true });

    const eventsPath = path.join(rDir, "events.jsonl");
    const outputPath = path.join(rDir, "last-message.txt");
    const stderrPath = path.join(rDir, "stderr.log");
    const specPath = path.join(rDir, "spec.json");

    const run: RunRecord = {
      runId,
      dragonName: name,
      scopeKey,
      cwd: dragon.cwd,
      prompt,
      sessionMode,
      sandbox,
      sandboxSource,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      status: "starting",
      threadId: resumeThreadId,
      startedAt: nowIso,
      stepCount: 0,
      lastEvent: "queued",
      lastEventAt: nowIso,
      compactions: 0,
      eventsPath,
      outputPath,
      stderrPath,
    };

    dragon.activeRunId = runId;
    dragon.lastRunId = runId;
    saveRun(this.config.stateDir, run);
    saveDragon(this.config.stateDir, dragon);

    const spec: WorkerSpec = {
      runId,
      dragonName: name,
      scopeKey,
      stateDir: this.config.stateDir,
      codexBin: this.config.codexBin,
      codexPrefixArgs: this.config.codexPrefixArgs,
      codexHome: this.config.codexHome,
      cwd: dragon.cwd,
      prompt,
      resumeThreadId,
      sandbox,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      extraArgs: input.extraArgs,
      eventsPath,
      outputPath,
      stderrPath,
    };
    atomicWriteJson(specPath, spec);

    const workerChild = spawn(process.execPath, [this.workerEntryPath, specPath], {
      cwd: dragon.cwd,
      env: this.env,
      detached: true,
      stdio: "ignore",
    });
    workerChild.unref();

    run.workerPid = workerChild.pid;
    saveRun(this.config.stateDir, run);

    const summaryLines = [
      `🐉 Dragon "${name}" started (${sessionMode}).`,
      `- **runId**: \`${runId}\``,
      `- **cwd**: \`${dragon.cwd}\`${dragon.worktreePath ? " (isolated worktree)" : ""}`,
      `- **sandbox**: \`${sandbox}\` (${sandboxSource})`,
      ...(input.model ? [`- **model**: \`${input.model}\``] : []),
      ...(input.reasoningEffort
        ? [`- **reasoningEffort**: \`${input.reasoningEffort}\``]
        : []),
      ...(resumeThreadId ? [`- **resuming thread**: \`${resumeThreadId}\``] : []),
      ...(peerNotes.length
        ? [
            `- **note**: other active dragon(s) sharing this cwd: ${peerNotes.join(", ")} (non-blocking)`,
          ]
        : []),
      `- Wait with \`dragon_wait(names: ["${name}"], toolSummary: "...")\`.`,
    ];

    return { text: summaryLines.join("\n"), dragon, run };
  }

  async dragonWait(
    input: DragonWaitInput,
    onProgress?: ProgressCallback
  ): Promise<{ text: string; timedOut: boolean; runs: RunRecord[] }> {
    const names = Array.from(
      new Set((input.names || []).map((n) => validateDragonName(n)))
    );
    if (names.length === 0) {
      throw new Error("names must contain at least one dragon name.");
    }

    const mode = input.mode === "any" ? "any" : "all";
    const timeoutSeconds = Math.min(
      3600,
      Math.max(1, Math.round(input.timeoutSeconds ?? 900))
    );
    const maxOutputChars = input.maxOutputChars ?? 12000;
    const deadline = Date.now() + timeoutSeconds * 1000;

    // Resolve initial dragon -> runId bindings
    const targets: Array<{
      name: string;
      scopeKey: string;
      runId: string;
    }> = [];

    for (const name of names) {
      const { dragon } = this.resolveTargetDragon(name, input.cwd);
      if (!dragon) {
        throw new Error(`Dragon "${name}" not found.`);
      }
      const runId = dragon.activeRunId || dragon.lastRunId;
      if (!runId) {
        throw new Error(`Dragon "${name}" has no runs yet.`);
      }
      targets.push({ name: dragon.name, scopeKey: dragon.scopeKey, runId });
    }

    let tick = 0;
    let lastProgressSentAt = 0;

    while (true) {
      const states: Array<{ dragon: DragonRecord; run: RunRecord }> = [];
      for (const t of targets) {
        const d = loadDragon(this.config.stateDir, t.scopeKey, t.name);
        const r = loadRun(this.config.stateDir, t.runId);
        if (!d || !r) {
          throw new Error(`State disappeared for dragon "${t.name}".`);
        }
        const reconciled = reconcileRun(this.config.stateDir, r);
        states.push({ dragon: d, run: reconciled });
      }

      const terminalCount = states.filter((s) =>
        isTerminalStatus(s.run.status)
      ).length;

      const done =
        mode === "any"
          ? terminalCount >= 1
          : terminalCount === states.length;

      if (done) {
        const reports = states.map((s) =>
          formatRunReport(s.dragon, s.run, maxOutputChars)
        );
        return {
          text: reports.join("\n\n---\n\n"),
          timedOut: false,
          runs: states.map((s) => s.run),
        };
      }

      const now = Date.now();
      if (onProgress && now - lastProgressSentAt >= 2000) {
        tick += 1;
        lastProgressSentAt = now;
        const summary = states
          .map(({ dragon, run }) => {
            const elapsed = formatDuration(
              now - new Date(run.startedAt).getTime()
            );
            const idle = computeIdleSeconds(run);
            const idlePart = idle >= 15 ? ` · idle ${idle}s` : "";
            return `🐉 ${dragon.name} [${run.status} · step ${run.stepCount} · ${run.lastEvent || "working"} · ${elapsed}${idlePart}]`;
          })
          .join(" | ");
        onProgress(summary, tick);
      }

      if (now >= deadline) {
        const parts = states.map(({ dragon, run }) => {
          const elapsed = formatDuration(
            now - new Date(run.startedAt).getTime()
          );
          const idle = computeIdleSeconds(run);
          if (isTerminalStatus(run.status)) {
            return formatRunReport(dragon, run, maxOutputChars);
          }
          return [
            `## 🐉 ${dragon.name} — STILL ${run.status.toUpperCase()} (wait timeout after ${timeoutSeconds}s)`,
            `- **Progress**: steps=${run.stepCount} | elapsed=${elapsed} | idle=${idle}s | lastEvent=${run.lastEvent || "working"}`,
            `- **Action**: Dragon is still running in the background (not killed). Call \`dragon_wait(names: ["${dragon.name}"])\` to keep waiting, or \`dragon_stop(name: "${dragon.name}")\` to stop it.`,
          ].join("\n");
        });
        return {
          text: parts.join("\n\n---\n\n"),
          timedOut: true,
          runs: states.map((s) => s.run),
        };
      }

      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }

  dragonStatus(input: DragonStatusInput = {}): { text: string } {
    if (input.name) {
      const { dragon } = this.resolveTargetDragon(input.name, input.cwd);
      if (!dragon) {
        return { text: `Dragon "${input.name}" not found.` };
      }
      const runId = dragon.activeRunId || dragon.lastRunId;
      const run = runId
        ? loadRun(this.config.stateDir, runId)
        : null;
      const reconciled = run ? this.enrichLiveMetrics(reconcileRun(this.config.stateDir, run)) : null;

      const lines: string[] = [
        `## 🐉 ${dragon.name}`,
        `- **Workspace**: \`${dragon.cwd}\`${dragon.worktreePath ? " (worktree)" : ""}`,
        `- **Active thread**: ${dragon.threadId ? `\`${dragon.threadId}\` (\`codex resume ${dragon.threadId}\`)` : "(none yet)"}`,
        `- **History threads**: ${dragon.history.length > 0 ? dragon.history.map((h) => `\`${h.threadId}\` (${h.reason})`).join(", ") : "(none)"}`,
        `- **Host permission default**: ${this.config.hostPermission.fullAccess ? `full-access (inherited via ${this.config.hostPermission.matchedArg})` : "workspace-write"}`,
      ];

      if (reconciled) {
        const idle = computeIdleSeconds(reconciled);
        lines.push(
          `- **Latest run**: \`${reconciled.runId}\` | status=${reconciled.status} | steps=${reconciled.stepCount} | idle=${idle}s | lastEvent=${reconciled.lastEvent || "—"}`
        );
        lines.push(
          `- **Context**: tokens=${formatTokens(reconciled.contextTokens)} | compactions=${reconciled.compactions}`
        );
        lines.push(`- **Logs**: \`${reconciled.eventsPath}\``);

        if (isTerminalStatus(reconciled.status) && reconciled.lastAgentMessage) {
          const cap = input.maxOutputChars ?? 4000;
          const body =
            reconciled.lastAgentMessage.length > cap
              ? `${reconciled.lastAgentMessage.slice(0, cap)}\n... [truncated]`
              : reconciled.lastAgentMessage;
          lines.push("", "### Last Reply", body);
        }
      }

      if (input.includeDiff) {
        lines.push(
          "",
          "### Working Tree Diff",
          "```diff",
          getFullGitDiff(dragon.cwd),
          "```"
        );
      }

      return { text: lines.join("\n") };
    }

    const scopeKey = input.allWorkspaces
      ? undefined
      : resolveScope(path.resolve(input.cwd || process.cwd())).scopeKey;
    const dragons = listDragons(this.config.stateDir, scopeKey);

    if (dragons.length === 0) {
      return {
        text: `No dragons in ${input.allWorkspaces ? "any workspace" : "this workspace"}. Host default sandbox: ${this.config.hostPermission.fullAccess ? "full-access (inherited)" : "workspace-write"}.`,
      };
    }

    const rows = [
      "| Dragon | Status | Steps | Context | Sandbox | Thread / Resume |",
      "|---|---|---:|---|---|---|",
    ];
    for (const d of dragons) {
      const r = d.activeRunId
        ? loadRun(this.config.stateDir, d.activeRunId)
        : d.lastRunId
          ? loadRun(this.config.stateDir, d.lastRunId)
          : null;
      const rec = r ? this.enrichLiveMetrics(reconcileRun(this.config.stateDir, r)) : null;
      const statusStr = rec
        ? isTerminalStatus(rec.status)
          ? rec.status
          : `${rec.status} (idle ${computeIdleSeconds(rec)}s)`
        : "idle";
      const ctxStr = rec
        ? `${formatTokens(rec.contextTokens)}${rec.compactions > 0 ? ` / c${rec.compactions}` : ""}`
        : "—";
      const threadStr = d.threadId ? `\`${d.threadId.slice(0, 8)}...\`` : "—";
      rows.push(
        `| **${d.name}** | ${statusStr} | ${rec?.stepCount ?? 0} | ${ctxStr} | ${d.lastSandbox} | ${threadStr} |`
      );
    }

    return { text: rows.join("\n") };
  }

  dragonStop(input: DragonStopInput): { text: string } {
    const { dragon } = this.resolveTargetDragon(input.name, input.cwd);
    if (!dragon) {
      return { text: `Dragon "${input.name}" not found.` };
    }

    const actions: string[] = [];

    if (dragon.activeRunId) {
      const run = loadRun(this.config.stateDir, dragon.activeRunId);
      if (run) {
        const rec = reconcileRun(this.config.stateDir, run);
        if (!isTerminalStatus(rec.status)) {
          if (rec.codexPid && isPidAlive(rec.codexPid)) {
            try {
              process.kill(rec.codexPid, "SIGTERM");
              actions.push(`sent SIGTERM to codex (pid ${rec.codexPid})`);
            } catch {
              // ignore
            }
          }
          if (rec.workerPid && isPidAlive(rec.workerPid)) {
            try {
              process.kill(rec.workerPid, "SIGTERM");
              actions.push(`sent SIGTERM to worker (pid ${rec.workerPid})`);
            } catch {
              // ignore
            }
          }
          rec.status = "stopped";
          rec.endedAt = new Date().toISOString();
          rec.durationMs = Math.max(
            0,
            Date.now() - new Date(rec.startedAt).getTime()
          );
          saveRun(this.config.stateDir, rec);
        }
      }
      dragon.activeRunId = undefined;
      dragon.updatedAt = new Date().toISOString();
      saveDragon(this.config.stateDir, dragon);
    }

    if (input.cleanupWorktree && dragon.worktreePath && dragon.repoRoot) {
      const removed = removeDragonWorktree(dragon.repoRoot, dragon.worktreePath);
      actions.push(
        removed
          ? `removed worktree \`${dragon.worktreePath}\``
          : `worktree \`${dragon.worktreePath}\` already absent or could not be removed`
      );
      dragon.worktreePath = undefined;
      saveDragon(this.config.stateDir, dragon);
    }

    if (input.remove) {
      deleteDragon(this.config.stateDir, dragon.scopeKey, dragon.name);
      actions.push(`removed dragon "${dragon.name}" from registry`);
    }

    if (actions.length === 0) {
      actions.push(`dragon "${dragon.name}" was already idle`);
    }

    return { text: `🐉 ${dragon.name}: ${actions.join("; ")}.` };
  }
}
