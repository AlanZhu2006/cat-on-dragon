---
name: cat-on-dragon
description: >-
  Orchestrate persistent named Codex CLI sessions (Dragons) from Antigravity
  (the Cat) using four minimal MCP verbs: dragon_run, dragon_wait,
  dragon_status, and dragon_stop. Use for hard engineering or research tasks,
  independent verification/audits, parallel worktree trials, or multi-stage
  long-running loops driven by Antigravity's native schedule.
---

# Cat on Dragon (`dragon_*`)

Let Antigravity hold the reins while Codex pulls the heavy plow.

## The Four Verbs

1. **`dragon_run(name, prompt, ...)`**
   - Creates a persistent named Dragon (scoped to the current Git repo / `cwd`) or resumes its existing `threadId`.
   - Pass `fresh: true` to start a clean Codex thread under the same name (the previous `threadId` is preserved in `history`).
   - Pass `resumeThreadId` to adopt and resume an existing external Codex session under a Dragon name.
   - Pass `reasoningEffort` (`"medium"` / `"high"` / `"xhigh"`) when a turn needs deeper reasoning or faster iteration.
   - Pass `worktree: true` on a new Dragon to give it an isolated Git worktree (never auto-deleted unless you pass `cleanupWorktree: true` to `dragon_stop`).
   - **Sandbox inheritance**: omit `sandbox` to inherit from host Antigravity (`full-access` when AGY runs with `--dangerously-skip-permissions`, otherwise `workspace-write`). Override per call (e.g. `sandbox: "read-only"` for an independent audit).

2. **`dragon_wait(names, toolSummary, mode?, timeoutSeconds?)`**
   - Zero-token background wait for one or more Dragons (`mode: "all"` or `"any"`).
   - Streams live step/activity progress to the status bar; never kills a Dragon on timeout.
   - Returns an objective **Ground-Truth Header** (`exitCode`, `duration`, `steps`, `changedFiles`, `git diff --stat`, `contextTokens`, `compactions`, `threadId`, log path) plus the Dragon's reply.

3. **`dragon_status(name?, includeDiff?, allWorkspaces?)`**
   - Lists Dragons in the workspace or inspects one Dragon's live `idleSeconds`, context token usage, thread history, `codex resume <threadId>` command, and optional full `git diff`.
   - Do not poll this in a loop—use `dragon_wait`.

4. **`dragon_stop(name, remove?, cleanupWorktree?)`**
   - Stops an active turn, and optionally removes the Dragon record or cleans up its isolated worktree.

## Patterns That Work Well

- **When to call a Dragon**: reach for Codex on hard/complex problems, multi-file engineering, deep debugging, or whenever an independent second opinion / code review is valuable. Handle simple 1-step lookups or tiny edits directly.
- **Independent cross-check**: on tricky repositories, reading key files yourself and letting the Dragon read independently gives genuine two-model verification.
- **Managing Dragon context**: watch `contextTokens` and `compactions` in the Ground-Truth Header. Keep resuming while continuity helps; flip `fresh: true` (or spawn a fresh `read-only` Dragon) when context gets bloated or you want an unbiased critique.
- **Long-running / overnight loops**: run a Dragon, wait with `dragon_wait` (or pair with Antigravity's native `schedule` for periodic check-ins), review actual diffs/metrics between stages, and decide whether to continue, pivot, or stop.
