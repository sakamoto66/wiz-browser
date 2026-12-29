/** `session` of the research CLIs (not shipped): close/list sessions and manage saved profiles and logins (`auth`). */

import { OK, print } from "../../src/commands/context.ts";
import type { CommandDef } from "../../src/commands/types.ts";
import { compactJson } from "../../src/mcp/format.ts";
import { executeSession } from "../../src/service/session.ts";
import type { SessionAction } from "../../src/service/types.ts";

export const sessionCommand: CommandDef = {
  name: "session",
  spec: () => ({
    help: "Close/list sessions or manage saved profiles and logins",
    positionals: [
      {
        name: "action",
        choices: [
          "close",
          "list",
          "profile_login",
          "profile_list",
          "profile_delete",
          "auth_save",
          "auth_list",
          "auth_delete",
        ],
      },
      { name: "name", optional: true },
    ],
    options: [
      { name: "id", type: "string", default: "default", help: "Session id" },
      {
        name: "status",
        type: "string",
        choices: ["done", "blocked", "budget", "error", "abandoned"],
        help: "Close status",
      },
      { name: "reason", type: "string", help: "Close reason/evidence" },
      { name: "lesson", type: "string", help: "A short fact for next time, used once the user approves it" },
      { name: "url", type: "string", help: "Login URL for profile_login" },
      { name: "chrome", type: "string", choices: ["auto", "linux", "windows"], help: "Chrome host" },
    ],
  }),
  async run(args) {
    const result = await executeSession({
      action: args.action as SessionAction,
      session: args.id,
      status: args.status ?? undefined,
      reason: args.reason ?? undefined,
      lesson: args.lesson ?? undefined,
      name: args.name ?? undefined,
      url: args.url ?? undefined,
      chrome: args.chrome ?? undefined,
    });
    print(compactJson(result));
    return OK;
  },
};
