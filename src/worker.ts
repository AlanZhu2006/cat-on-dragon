import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { captureGitSnapshot, computeGitDiffSummary } from "./git.ts";
import {
  loadDragon,
  loadRun,
  readJsonSafe,
  saveDragon,
  saveRun,
} from "./registry.ts";
import { inspectNativeRollout, parseCodexExecLine } from "./rollout.ts";
import type { RunRecord, WorkerSpec } from "./types.ts";

export function buildCodexArgs(spec: WorkerSpec): string[] {
  const args: string[] = [...spec.codexPrefixArgs];

  if (spec.resumeThreadId) {
    args.push("exec", "resume", "--json", "--skip-git-repo-check");
    args.push("-o", spec.outputPath);
    if (spec.sandbox === "full-access") {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else {
      args.push("-c", `sandbox_mode="${spec.sandbox}"`);
      args.push("-c", 'approval_policy="never"');
    }
    if (spec.model) {
      args.push("-m", spec.model);
    }
    if (spec.reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${spec.reasoningEffort}"`);
    }
    if (spec.extraArgs?.length) {
      args.push(...spec.extraArgs);
    }
    args.push(spec.resumeThreadId, "-");
  } else {
    args.push("exec", "--json", "--skip-git-repo-check");
    args.push("-o", spec.outputPath);
    args.push("-C", spec.cwd);
    if (spec.sandbox === "full-access") {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else {
      args.push("-s", spec.sandbox);
      args.push("-c", 'approval_policy="never"');
    }
    if (spec.model) {
      args.push("-m", spec.model);
    }
    if (spec.reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${spec.reasoningEffort}"`);
    }
    if (spec.extraArgs?.length) {
      args.push(...spec.extraArgs);
    }
    args.push("-");
  }

  return args;
}

function finalizeRun(
  spec: WorkerSpec,
  run: RunRecord,
  preSnapshot: ReturnType<typeof captureGitSnapshot>,
  status: RunRecord["status"],
  exitCode: number | null,
  error?: string
): void {
  const endedAt = new Date().toISOString();
  const durationMs = Math.max(
    0,
    Date.now() - new Date(run.startedAt).getTime()
  );

  // Fallback to -o output file if JSONL stream missed the final agent message
  if (!run.lastAgentMessage && fs.existsSync(spec.outputPath)) {
    try {
      const fromFile = fs.readFileSync(spec.outputPath, "utf8").trim();
      if (fromFile) run.lastAgentMessage = fromFile;
    } catch {
      // ignore
    }
  }

  // Ground-truth git diff summary
  const gitSummary = computeGitDiffSummary(spec.cwd, preSnapshot);
  if (gitSummary.isGitRepo) {
    run.changedFiles = gitSummary.changedFiles;
    run.diffStat = gitSummary.diffStat;
  }

  // Enrich with native Codex rollout metrics (compactions & latest token count)
  if (run.threadId) {
    const nativeMetrics = inspectNativeRollout(run.threadId, spec.codexHome);
    if (nativeMetrics) {
      run.compactions = Math.max(run.compactions, nativeMetrics.compactions);
      if (nativeMetrics.contextTokens !== undefined) {
        run.contextTokens = nativeMetrics.contextTokens;
      }
      if (nativeMetrics.cachedInputTokens !== undefined) {
        run.cachedInputTokens = nativeMetrics.cachedInputTokens;
      }
      if (nativeMetrics.outputTokens !== undefined) {
        run.outputTokens = nativeMetrics.outputTokens;
      }
    }
  }

  run.status = status;
  run.endedAt = endedAt;
  run.durationMs = durationMs;
  run.exitCode = exitCode;
  if (error) run.error = error;

  saveRun(spec.stateDir, run);

  const dragon = loadDragon(spec.stateDir, spec.scopeKey, spec.dragonName);
  if (dragon) {
    if (run.threadId) {
      dragon.threadId = run.threadId;
    }
    if (dragon.activeRunId === run.runId) {
      dragon.activeRunId = undefined;
    }
    dragon.lastRunId = run.runId;
    dragon.updatedAt = endedAt;
    saveDragon(spec.stateDir, dragon);
  }
}

async function main(): Promise<void> {
  const specPath = process.argv[2];
  if (!specPath) {
    process.stderr.write("Usage: worker <spec.json>\n");
    process.exit(2);
  }

  const spec = readJsonSafe<WorkerSpec>(specPath);
  if (!spec) {
    process.stderr.write(`Failed to read worker spec: ${specPath}\n`);
    process.exit(2);
  }

  const run = loadRun(spec.stateDir, spec.runId);
  if (!run) {
    process.stderr.write(`Run record missing: ${spec.runId}\n`);
    process.exit(2);
  }

  const preSnapshot = captureGitSnapshot(spec.cwd);
  run.workerPid = process.pid;
  run.status = "running";
  run.lastEvent = "spawning codex";
  run.lastEventAt = new Date().toISOString();
  saveRun(spec.stateDir, run);

  const args = buildCodexArgs(spec);
  const eventsStream = fs.createWriteStream(spec.eventsPath, { flags: "a" });
  const stderrStream = fs.createWriteStream(spec.stderrPath, { flags: "a" });

  let stoppedBySignal = false;
  let finalized = false;
  let lastSaveAt = Date.now();

  const child = spawn(spec.codexBin, args, {
    cwd: spec.cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  run.codexPid = child.pid;
  saveRun(spec.stateDir, run);

  const maybeFlushRun = (force = false): void => {
    const now = Date.now();
    if (force || now - lastSaveAt >= 400) {
      lastSaveAt = now;
      saveRun(spec.stateDir, run);
    }
  };

  // Deliver prompt via stdin cleanly (multiline UTF-8 safe)
  child.stdin.on("error", () => {
    // ignore EPIPE if codex exits early
  });
  child.stdin.write(spec.prompt);
  child.stdin.end();

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    eventsStream.write(line + "\n");
    const delta = parseCodexExecLine(line);
    if (!delta) return;

    const nowIso = new Date().toISOString();
    let forceSave = false;

    if (delta.threadId) {
      run.threadId = delta.threadId;
      forceSave = true;
      const dragon = loadDragon(spec.stateDir, spec.scopeKey, spec.dragonName);
      if (dragon && !dragon.threadId) {
        dragon.threadId = delta.threadId;
        dragon.updatedAt = nowIso;
        saveDragon(spec.stateDir, dragon);
      }
    }
    if (delta.stepDelta) {
      run.stepCount += delta.stepDelta;
    }
    if (delta.lastEvent) {
      run.lastEvent = delta.lastEvent;
      run.lastEventAt = nowIso;
    }
    if (delta.agentMessage) {
      run.lastAgentMessage = delta.agentMessage;
    }
    if (delta.contextTokens !== undefined) {
      run.contextTokens = delta.contextTokens;
      forceSave = true;
    }
    if (delta.cachedInputTokens !== undefined) {
      run.cachedInputTokens = delta.cachedInputTokens;
    }
    if (delta.outputTokens !== undefined) {
      run.outputTokens = delta.outputTokens;
    }
    if (delta.compactionDelta) {
      run.compactions += delta.compactionDelta;
      forceSave = true;
    }
    if (delta.error) {
      run.error = delta.error;
      forceSave = true;
    }

    maybeFlushRun(forceSave);
  });

  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrStream.write(chunk);
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const handleStopSignal = (sig: NodeJS.Signals): void => {
    stoppedBySignal = true;
    run.lastEvent = `stopping (${sig})`;
    run.lastEventAt = new Date().toISOString();
    saveRun(spec.stateDir, run);
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 3000).unref();
  };

  process.on("SIGTERM", () => handleStopSignal("SIGTERM"));
  process.on("SIGINT", () => handleStopSignal("SIGINT"));

  child.on("error", (err) => {
    if (finalized) return;
    finalized = true;
    eventsStream.end();
    stderrStream.end();
    finalizeRun(
      spec,
      run,
      preSnapshot,
      "failed",
      null,
      `Failed to spawn "${spec.codexBin}": ${err.message}`
    );
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (finalized) return;
    finalized = true;
    rl.close();
    eventsStream.end();
    stderrStream.end();

    let status: RunRecord["status"];
    let errMsg = run.error;

    if (stoppedBySignal) {
      status = "stopped";
    } else if (code === 0 && !run.error) {
      status = "completed";
    } else {
      status = "failed";
      if (!errMsg) {
        const cleanErr = stderrTail.trim();
        errMsg = cleanErr
          ? `Codex exited with code ${code ?? signal}: ${cleanErr.slice(-500)}`
          : `Codex exited with code ${code ?? signal}`;
      }
    }

    finalizeRun(spec, run, preSnapshot, status, code, errMsg);
    process.exit(status === "completed" ? 0 : 1);
  });
}

// Run when executed directly as bundled worker entrypoint
const isDirectExec =
  process.argv[1] &&
  (process.argv[1].endsWith("worker.cjs") ||
    process.argv[1].endsWith("worker.ts") ||
    process.argv[1].endsWith("worker.js"));

if (isDirectExec) {
  main().catch((err) => {
    process.stderr.write(`Worker fatal error: ${String(err)}\n`);
    process.exit(1);
  });
}
