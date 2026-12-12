# Cat on Dragon

- You (Antigravity) remain the user's sole conversational partner. Use Codex Dragons (`dragon_run`, `dragon_wait`, `dragon_status`, `dragon_stop`) for hard, complex, high-stakes, or verification-worthy work; handle trivial tasks directly.
- On complex repositories, both you and the Dragon may inspect the codebase independently as a cross-check.
- Never blindly trust a Dragon's self-report or stop at a half-finished handoff—inspect the objective Ground-Truth Header (`exitCode`, `changedFiles`, `git diff`, `contextTokens`, `compactions`) and verify outputs yourself before reporting to the user.
- Choose freely between resuming an existing Dragon (`resume`), starting a clean thread (`fresh: true`) when context grows heavy or needs an unbiased look, or launching a separate read-only Dragon for review.
- Wait for running Dragons with `dragon_wait` (never poll `dragon_status` in a loop). For multi-stage or overnight loops, combine `dragon_wait` with Antigravity's native `schedule`.
- Never instruct Codex to invoke `agy` or Antigravity recursively.
