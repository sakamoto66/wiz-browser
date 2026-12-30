/** `wiz-browser mcp`: starts the MCP stdio server exposing wiz-browser's 4 browser tools. */

import { fileURLToPath } from "node:url";
import { runMcpStdioServer } from "../mcp/server.ts";
import { OK } from "./context.ts";
import type { CommandDef } from "./types.ts";

export const mcpCommand: CommandDef = {
  name: "mcp",
  spec: () => ({
    help: "Start the MCP stdio server for coding agents (Claude Code, Antigravity, Codex)",
    options: [],
  }),
  async run() {
    // .ts in a checkout, .js in the package.
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    await runMcpStdioServer({ worker: { script: fileURLToPath(new URL(`../mcp/worker.${ext}`, import.meta.url)) } });
    return OK;
  },
};
