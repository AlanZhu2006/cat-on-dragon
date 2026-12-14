---
name: cat-on-dragon
description: >-
  Orchestrate persistent named Codex CLI sessions (Dragons) from Antigravity
  (the Cat) using four minimal MCP verbs: dragon_run, dragon_wait,
  dragon_status, and dragon_stop. Use for hard engineering or research tasks,
  independent verification/audits, parallel worktree trials, or multi-stage
  long-running loops driven by Antigravity's native schedule.
---

# Cat on Dragon

## Start or continue

`dragon_run(name, prompt, ...)` starts a turn in the current Git repository or working directory. A name resumes its thread in that workspace. Use `fresh: true` to archive the current thread and start over, or `resumeThreadId` to adopt an existing thread.

- Set `sandbox: "read-only"` explicitly on every read-only turn, including resumes. Each call resolves permissions independently, in order from explicit setting to `CRD_DEFAULT_SANDBOX` to the host default. Check the reported permission.
- For literature reviews, current documentation or other external verification, also set `networkAccess: true` each turn. Check for `read-only+network`, use public HTTP APIs via curl even without a search tool, and request source links. Keep private material local. If blocked, report incomplete verification and resume the same Dragon with the correct permissions; never grant write access to fix networking.
- Omit `reasoningEffort` for the configured default. Override with `medium`, `high` or `xhigh` as needed.
- Use `worktree: true` on a new Dragon for an isolated Git checkout.

## Wait and recover

Use `dragon_wait(names, toolSummary, mode?, timeoutSeconds?)` for background waits. The default waits for all runs. With `mode: "any"`, other runs may still be active. After a timeout, wait again on the same names. Avoid polling.

`dragon_status()` lists the workspace. Pass `allWorkspaces: true` to list all workspaces. Pass a name for run details, cache usage, logs and the resume command. Add `includeHistory: true` for archived thread IDs.

When external work outlives a turn, track the original job ID with the available job waiter or scheduler. Check the job and its outputs before resubmitting.

## Stop

`dragon_stop(name)` stops the active turn. Use `remove: true` to delete its record and `cleanupWorktree: true` to remove the isolated worktree only when its contents are no longer needed.
