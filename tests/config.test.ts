import assert from "node:assert/strict";
import test from "node:test";
import {
  detectHostFullAccess,
  normalizeSandbox,
  parsePrefixArgs,
  resolveSandbox,
} from "../src/config.ts";

test("detectHostFullAccess detects --dangerously-skip-permissions on parent agy process", () => {
  const table: Record<number, { ppid: number; cmdline: string }> = {
    200: { ppid: 100, cmdline: "node /plugin/dist/server.cjs" },
    100: {
      ppid: 1,
      cmdline: "/usr/local/bin/agy --dangerously-skip-permissions",
    },
  };
  const info = detectHostFullAccess(200, {}, (pid) => table[pid] ?? null);
  assert.equal(info.fullAccess, true);
  assert.equal(info.matchedPid, 100);
  assert.equal(info.matchedArg, "--dangerously-skip-permissions");
});

test("detectHostFullAccess returns false for normal guarded agy parent", () => {
  const table: Record<number, { ppid: number; cmdline: string }> = {
    200: { ppid: 100, cmdline: "node /plugin/dist/server.cjs" },
    100: { ppid: 1, cmdline: "/usr/local/bin/agy --conversation abc" },
  };
  const info = detectHostFullAccess(200, {}, (pid) => table[pid] ?? null);
  assert.equal(info.fullAccess, false);
});

test("resolveSandbox precedence: explicit > env > host-inherited > default", () => {
  const hostFull = { fullAccess: true, matchedArg: "--dangerously-skip-permissions" };
  const hostNormal = { fullAccess: false };

  // Explicit wins over everything
  assert.deepEqual(
    resolveSandbox("read-only", { CRD_DEFAULT_SANDBOX: "full-access" }, hostFull),
    { sandbox: "read-only", source: "explicit" }
  );

  // Env wins over host inheritance
  assert.deepEqual(
    resolveSandbox(undefined, { CRD_DEFAULT_SANDBOX: "workspace-write" }, hostFull),
    { sandbox: "workspace-write", source: "env" }
  );

  // Host full-access inheritance
  assert.deepEqual(resolveSandbox(undefined, {}, hostFull), {
    sandbox: "full-access",
    source: "host-inherited",
  });

  // Safe default when host is not full-access
  assert.deepEqual(resolveSandbox(undefined, {}, hostNormal), {
    sandbox: "workspace-write",
    source: "default",
  });
});

test("normalizeSandbox and parsePrefixArgs handle aliases and JSON arrays", () => {
  assert.equal(normalizeSandbox("danger-full-access"), "full-access");
  assert.equal(normalizeSandbox("yolo"), "full-access");
  assert.equal(normalizeSandbox("READ-ONLY"), "read-only");
  assert.equal(normalizeSandbox("invalid"), undefined);

  assert.deepEqual(parsePrefixArgs('["--profile", "work"]'), [
    "--profile",
    "work",
  ]);
  assert.deepEqual(parsePrefixArgs("--foo bar"), ["--foo", "bar"]);
});
