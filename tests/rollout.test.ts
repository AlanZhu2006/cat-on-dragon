import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectNativeRollout, parseCodexExecLine } from "../src/rollout.ts";

test("parseCodexExecLine parses thread, items, usage, compaction, and failures", () => {
  assert.deepEqual(
    parseCodexExecLine(
      JSON.stringify({ type: "thread.started", thread_id: "tid-123" })
    ),
    { threadId: "tid-123", lastEvent: "thread started" }
  );

  const shellItem = parseCodexExecLine(
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "npm test" },
    })
  );
  assert.equal(shellItem?.stepDelta, 1);
  assert.equal(shellItem?.lastEvent, "shell: npm test");

  const msgItem = parseCodexExecLine(
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "All tests pass." },
    })
  );
  assert.equal(msgItem?.agentMessage, "All tests pass.");
  assert.equal(msgItem?.stepDelta, 1);

  const turnDone = parseCodexExecLine(
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 42000,
        cached_input_tokens: 30000,
        output_tokens: 900,
      },
    })
  );
  assert.equal(turnDone?.contextTokens, 42000);
  assert.equal(turnDone?.cachedInputTokens, 30000);
  assert.equal(turnDone?.outputTokens, 900);

  const comp = parseCodexExecLine(JSON.stringify({ type: "compacted" }));
  assert.equal(comp?.compactionDelta, 1);

  const failed = parseCodexExecLine(
    JSON.stringify({
      type: "turn.failed",
      error: { message: "rate limited" },
    })
  );
  assert.equal(failed?.error, "rate limited");
});

test("inspectNativeRollout reads compactions and latest token_count", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crd-rollout-"));
  try {
    const sessDir = path.join(tmp, "sessions", "2026", "12", "12");
    fs.mkdirSync(sessDir, { recursive: true });
    const tid = "01a2689f-8869-7133-8924-c52b2cd5e2f0";
    const file = path.join(sessDir, `rollout-2026-12-12T10-00-00-${tid}.jsonl`);
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id: tid } }),
        JSON.stringify({ type: "compacted", payload: {} }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 95000,
                cached_input_tokens: 80000,
                output_tokens: 1200,
              },
            },
          },
        }),
        JSON.stringify({ type: "compacted", payload: {} }),
      ].join("\n") + "\n",
      "utf8"
    );

    const metrics = inspectNativeRollout(tid, tmp);
    assert.ok(metrics);
    assert.equal(metrics.compactions, 2);
    assert.equal(metrics.contextTokens, 95000);
    assert.equal(metrics.cachedInputTokens, 80000);
    assert.equal(metrics.outputTokens, 1200);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
