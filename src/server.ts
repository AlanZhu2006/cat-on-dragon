import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { DragonManager } from "./manager.ts";
import type { ReasoningEffort, SandboxMode } from "./types.ts";

const TOOLS: Tool[] = [
  {
    name: "dragon_run",
    description:
      "Start or continue a persistent named Codex session (Dragon) asynchronously. If the named dragon already exists, resumes its threadId by default; pass fresh=true to start a clean thread while preserving previous threadIds in history. Set sandbox=read-only explicitly for each read-only turn, including resumes.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Short dragon name (e.g. 'refactor', 'audit', 'sim'). Unique per workspace.",
        },
        prompt: {
          type: "string",
          description: "Task or follow-up instruction for this dragon.",
        },
        cwd: {
          type: "string",
          description:
            "Working directory path. Defaults to current workspace directory.",
        },
        fresh: {
          type: "boolean",
          description:
            "Start a brand-new Codex thread under this dragon name (archiving the old threadId in history) instead of resuming.",
        },
        resumeThreadId: {
          type: "string",
          description:
            "Optional external Codex threadId (UUID) to adopt and resume directly under this dragon name.",
        },
        networkAccess: {
          type: "boolean",
          description: "Set true with explicit sandbox=read-only for online research, paper or API verification via HTTP. Repeat on resume. Local audits stay offline.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "full-access"],
          description:
            "Overrides CRD_DEFAULT_SANDBOX and host defaults for this turn only. Use read-only explicitly for audits.",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override. Omit to use Codex CLI default.",
        },
        reasoningEffort: {
          type: "string",
          enum: ["minimal", "low", "medium", "high", "xhigh", "ultra"],
          description:
            "Optional reasoning effort override for this turn (e.g. 'high' for hard design/audits, 'medium' for routine coding).",
        },
        worktree: {
          type: "boolean",
          description:
            "Opt-in isolated Git worktree for a newly created dragon (default false). Never auto-deleted unless dragon_stop(cleanupWorktree=true).",
        },
      },
      required: ["name", "prompt"],
    },
  },
  {
    name: "dragon_wait",
    description:
      "Wait for one or more dragons. Returns status, elapsed time, context usage and the reply. A timeout leaves unfinished runs active.",
    inputSchema: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Dragon name(s) to wait on.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path to resolve dragon names.",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description:
            "'all' waits until every named dragon finishes (default); 'any' returns as soon as the first one finishes.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Max seconds to wait (default 900, max 3600).",
        },
        maxOutputChars: {
          type: "number",
          description:
            "Max characters of each dragon's final reply to inline (default 12000; full text is always saved on disk).",
        },
        toolSummary: {
          type: "string",
          description:
            "Concise 2-5 word label shown in the status bar while waiting (e.g. 'Dragon UI refactor').",
        },
      },
      // Do NOT include "toolSummary" in required: Antigravity automatically
      // appends "toolSummary" to required for eager MCP tools, and duplicating
      // it triggers JSON Schema 2020-12 uniqueItems validation failure.
      required: ["names"],
    },
  },
  {
    name: "dragon_status",
    description:
      "List dragons or inspect one by name for context, logs and resume details. Set includeHistory to see past thread IDs. Use dragon_wait for waiting.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Optional dragon name for detailed inspection.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path.",
        },
        allWorkspaces: {
          type: "boolean",
          description: "List dragons across all workspaces (when name omitted).",
        },
        includeHistory: {
          type: "boolean",
          description: "Show archived thread IDs for the named dragon (default false).",
        },
        maxOutputChars: {
          type: "number",
          description: "Max chars of last reply to include (default 4000).",
        },
      },
    },
  },
  {
    name: "dragon_stop",
    description:
      "Stop a running dragon turn, and optionally remove it from the registry or clean up its isolated git worktree.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Dragon name to stop.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path.",
        },
        remove: {
          type: "boolean",
          description: "Remove the dragon record from the registry.",
        },
        cleanupWorktree: {
          type: "boolean",
          description:
            "Remove the dragon's isolated git worktree if one was created (default false).",
        },
      },
      required: ["name"],
    },
  },
];

async function main(): Promise<void> {
  const manager = new DragonManager();

  const server = new Server(
    { name: "cat-on-dragon", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const progressToken = request.params._meta?.progressToken;

    try {
      if (name === "dragon_run") {
        if (args.networkAccess !== undefined && typeof args.networkAccess !== "boolean") {
          throw new Error("networkAccess must be a boolean");
        }
        const result = manager.dragonRun({
          networkAccess: args.networkAccess,
          name: String(args.name ?? ""),
          prompt: String(args.prompt ?? ""),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          fresh: typeof args.fresh === "boolean" ? args.fresh : undefined,
          resumeThreadId:
            typeof args.resumeThreadId === "string"
              ? args.resumeThreadId
              : undefined,
          sandbox:
            typeof args.sandbox === "string"
              ? (args.sandbox as SandboxMode)
              : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          reasoningEffort:
            typeof args.reasoningEffort === "string"
              ? (args.reasoningEffort as ReasoningEffort)
              : undefined,
          worktree:
            typeof args.worktree === "boolean" ? args.worktree : undefined,
        });
        return { content: [{ type: "text", text: result.text }] };
      }

      if (name === "dragon_wait") {
        const names = Array.isArray(args.names)
          ? args.names.map((x) => String(x))
          : [];
        const result = await manager.dragonWait(
          {
            names,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            mode: args.mode === "any" ? "any" : "all",
            timeoutSeconds:
              typeof args.timeoutSeconds === "number"
                ? args.timeoutSeconds
                : undefined,
            maxOutputChars:
              typeof args.maxOutputChars === "number"
                ? args.maxOutputChars
                : undefined,
            toolSummary:
              typeof args.toolSummary === "string"
                ? args.toolSummary
                : undefined,
          },
          progressToken !== undefined
            ? (message, progress, total) => {
                void server.notification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress,
                    ...(total !== undefined ? { total } : {}),
                    message,
                  },
                });
              }
            : undefined
        );
        return { content: [{ type: "text", text: result.text }] };
      }

      if (name === "dragon_status") {
        const result = manager.dragonStatus({
          name: typeof args.name === "string" ? args.name : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          allWorkspaces:
            typeof args.allWorkspaces === "boolean"
              ? args.allWorkspaces
              : undefined,
          includeHistory: args.includeHistory === true,
          maxOutputChars:
            typeof args.maxOutputChars === "number"
              ? args.maxOutputChars
              : undefined,
        });
        return { content: [{ type: "text", text: result.text }] };
      }

      if (name === "dragon_stop") {
        const result = manager.dragonStop({
          name: String(args.name ?? ""),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          remove: typeof args.remove === "boolean" ? args.remove : undefined,
          cleanupWorktree:
            typeof args.cleanupWorktree === "boolean"
              ? args.cleanupWorktree
              : undefined,
        });
        return { content: [{ type: "text", text: result.text }] };
      }

      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error in ${name}: ${msg}` }],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`cat-on-dragon MCP server fatal error: ${String(err)}\n`);
  process.exit(1);
});
