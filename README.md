<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Cat on Dragon logo" />
</p>

# Cat on Dragon (猫骑龙)

> *A gentle cat holding the reins of a heavy dragon.*
>
> Talk only to **Antigravity (the Cat)**. Let persistent **Codex CLI sessions (the Dragons)** do the heavy engineering, deep debugging, and independent verification behind the scenes.

---

## Philosophy

Most multi-agent plugins either wrap Codex as a stateless one-shot tool (losing context every turn) or hardcode brittle domain workflows that get in the way as models improve.

**Cat on Dragon** follows the Bitter Lesson and Unix philosophy:

1. **One conversational partner**: you only talk to Antigravity; Codex stays behind a tiny 4-verb control plane.
2. **Named, persistent Dragons**: each Dragon remembers its Codex `threadId` across turns—and Antigravity decides freely when to `resume`, start `fresh` (keeping old `threadId`s in history), or spin up a second read-only Dragon for review.
3. **Facts, not handcuffs**: no domain-specific rules, no forced rubrics, no auto-killing on idle, no auth/provider lock-in. Instead, every finished turn returns an objective **Ground-Truth Header** (`exitCode`, `duration`, `git diff --stat`, `contextTokens`, `compactions`, `threadId`) so the Cat sees reality, not just the Dragon's summary.
4. **Automatic host permission inheritance**: if Antigravity runs with `--dangerously-skip-permissions`, Dragons automatically inherit `full-access` (`--dangerously-bypass-approvals-and-sandbox`). Otherwise they default safely to `workspace-write`, with per-call overrides (e.g. `sandbox: "read-only"`).
5. **Detached durability & native scheduling**: Dragons run in detached worker processes that survive MCP reconnects. Wait with zero-token `dragon_wait`, and pair with Antigravity's native `schedule` for multi-stage or overnight loops.

---

## Architecture

```text
                You (talk only to Antigravity)
                              │
                              ▼
      ┌──────────────────────────────────────────────┐
      │  🐱 Cat: Antigravity                         │
      │  · Conversation, taste, global judgment      │
      │  · Native `schedule` + reactive `dragon_wait`│
      │  · Reads objective Ground-Truth Header       │
      └───────────────────────┬──────────────────────┘
                              │ 4 MCP verbs
                              ▼
      ┌──────────────────────────────────────────────┐
      │  cat-on-dragon MCP Server (dist/server.cjs)  │
      │  · Inherits AGY permission mode              │
      │  · Spawns detached worker.cjs per turn       │
      │  · Streams live progress & reads git/JSONL   │
      └───────────────────────┬──────────────────────┘
                              │ codex exec / resume --json
                              ▼
      ┌──────────────────────────────────────────────┐
      │  🐉 Named Persistent Dragons                 │
      │  · Scoped per Git repo / cwd                 │
      │  · Uses your existing `codex` auth/config    │
      │  · Native `codex resume <threadId>` anytime  │
      └──────────────────────────────────────────────┘
```

---

## The Four MCP Verbs

| Tool | Purpose |
|---|---|
| `dragon_run` | Start or continue a named Dragon asynchronously (`resume` by default; `fresh: true` archives the old `threadId` and starts clean; `resumeThreadId` adopts an external Codex thread; optional `reasoningEffort`, `model`, `sandbox`, `worktree`). |
| `dragon_wait` | Zero-token background wait on one or more Dragons (`mode: "all" \| "any"`, default 15m, max 60m). Streams live status-bar progress and returns the Ground-Truth Header + concise reply. |
| `dragon_status` | List Dragons in the workspace or inspect one Dragon's live `idleSeconds`, context tokens, compactions, thread history, `codex resume` command, and optional `git diff`. |
| `dragon_stop` | Stop an active turn, and optionally remove the Dragon or clean up its isolated worktree. |

---

## Requirements

- **Google Antigravity** (CLI, IDE, or App)
- **Node.js >= 20**
- **OpenAI Codex CLI (`codex`)** installed and authenticated via whatever method you prefer (subscription, API key, or external router—this plugin never touches your auth or billing).

---

## Install & Build

```bash
git clone https://github.com/pengyue-polaron/cat-on-dragon.git
cd cat-on-dragon
npm install
npm run check           # typecheck + bundle dist/server.cjs & dist/worker.cjs + run tests
./scripts/install.sh    # installs into ~/.gemini/config/plugins/cat-on-dragon
```

Validate anytime with `agy plugin validate ~/.gemini/config/plugins/cat-on-dragon --strict`.

### Optional Environment Variables

| Variable | Default | Description |
|---|---|---|
| `CRD_CODEX_BIN` | `codex` | Codex executable name or path (pass-through; auth stays external). |
| `CRD_CODEX_ARGS` | *(empty)* | Optional prefix args for wrapper binaries (JSON array or space-separated). |
| `CRD_DEFAULT_SANDBOX` | *(auto)* | Override default sandbox (`read-only`, `workspace-write`, `full-access`). When unset, inherits `full-access` if host `agy` has `--dangerously-skip-permissions`, else `workspace-write`. |
| `CRD_STATE_DIR` | `~/.local/state/cat-on-dragon` | Directory storing dragon registry, run logs, and opt-in worktrees. |

---

## License

MIT
