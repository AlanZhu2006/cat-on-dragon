import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_CJS = path.resolve(import.meta.dirname, "../dist/server.cjs");

test("MCP stdio protocol exposes exact 4 verbs and runs end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crd-proto-"));
  const stateDir = path.join(tmp, "state");
  const fakeCodex = path.join(tmp, "fake-codex.mjs");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8").trim();
console.log(JSON.stringify({ type: "thread.started", thread_id: "tid-proto-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "echo:" + prompt } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 20 } }));
`,
    { mode: 0o755 }
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_CJS],
    env: {
      ...process.env,
      CRD_CODEX_BIN: fakeCodex,
      CRD_STATE_DIR: stateDir,
      CRD_HOST_FULL_ACCESS: "1",
    },
  });

  const client = new Client(
    { name: "crd-test-client", version: "0.1.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "dragon_run",
      "dragon_status",
      "dragon_stop",
      "dragon_wait",
    ]);
    const status = listed.tools.find((t) => t.name === "dragon_status")!;
    assert.ok(status.inputSchema.properties?.includeHistory);
    assert.equal(status.inputSchema.properties?.includeDiff, undefined);
    // Ensure no tool puts toolSummary in required (Antigravity auto-appends it)
    for (const tool of listed.tools) {
      const req = (tool.inputSchema.required ?? []) as string[];
      assert.equal(req.includes("toolSummary"), false, `${tool.name} must not require toolSummary`);
    }

    const runRes = await client.callTool({
      name: "dragon_run",
      arguments: { name: "scout", cwd: tmp, prompt: "hello dragon" },
    });
    const runText = (runRes.content as Array<{ text: string }>)[0].text;
    assert.match(runText, /full-access/);

    const waitRes = await client.callTool({
      name: "dragon_wait",
      arguments: {
        names: ["scout"],
        cwd: tmp,
        timeoutSeconds: 15,
        toolSummary: "Wait scout",
      },
    });
    const waitText = (waitRes.content as Array<{ text: string }>)[0].text;
    assert.match(waitText, /COMPLETED/);
    assert.match(waitText, /echo:hello dragon/);
    assert.doesNotMatch(waitText, /tid-proto-1|Logs|events\.jsonl|codex resume|Workspace/);
    assert.match(waitText, /context=500 .*compactions=0/);
    const details = await client.callTool({
      name: "dragon_status",
      arguments: { cwd: tmp, name: "scout" },
    });
    const detailText = (details.content as Array<{ text: string }>)[0].text;
    assert.match(detailText, /codex resume tid-proto-1/);
    assert.match(detailText, /events\.jsonl/);

    const statusRes = await client.callTool({
      name: "dragon_status",
      arguments: { cwd: tmp },
    });
    const statusText = (statusRes.content as Array<{ text: string }>)[0].text;
    assert.match(statusText, /\*\*scout\*\*/);
  } finally {
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
