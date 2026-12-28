/** Registry of wiz-browser's CLI commands. Browser operations are MCP tools only (see mcp/). */

import type { CommandSpec } from "../args.ts";
import { mcpCommand } from "./mcp.ts";
import type { CommandDef } from "./types.ts";

// Loaded on demand so `wiz-browser mcp` does not pull playwright-core into its parent process.
const doctorCommand: CommandDef = {
  name: "doctor",
  spec: () => ({
    help: "Check Node.js, Chrome, browsers.json, aux.json, TYPESAFE_API_KEY, playbooks; --browser/--aux tries one",
    options: [
      {
        name: "browser",
        type: "string",
        help: "Start this browser (built-in or from browsers.json), try what it can do, and stop it",
      },
      {
        name: "aux",
        type: "string",
        help: "Validate a model from aux.json and send a minimal live probe",
      },
      {
        name: "vision",
        type: "boolean",
        default: false,
        help: "Send a 320x320 test image to verify Jev Vision box API",
      },
      { name: "json", type: "boolean", default: false, help: "Output diagnostics as JSON" },
    ],
    conflicts: [["browser", "aux"]],
  }),
  run: async (args) => (await import("./doctor.ts")).runDoctorCommand(args),
};

const DEFINITIONS: CommandDef[] = [mcpCommand, doctorCommand];

/** Builds the CommandSpec table passed to args.parse(). */
export function commandSpecs(): Record<string, CommandSpec> {
  const specs: Record<string, CommandSpec> = {};
  for (const def of DEFINITIONS) {
    specs[def.name] = { ...def.spec(), run: def.run };
  }
  return specs;
}
