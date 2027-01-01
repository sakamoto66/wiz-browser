/** `do` of the research CLIs (not shipped): unified goal-driven Jev execution (auto-session, auto-playbook, DOM + Vision fallback). */

import { OK, print } from "../../src/commands/context.ts";
import type { CommandDef } from "../../src/commands/types.ts";
import { compactJson } from "../../src/mcp/format.ts";
import { executeDo } from "../../src/service/do.ts";
import type { DoInput, SessionMode } from "../../src/service/types.ts";
import { parseKv } from "./kv.ts";

export const doCommand: CommandDef = {
  name: "do",
  spec: () => ({
    help: "Run Jev autonomously toward a browser goal (DOM + Vision fallback)",
    options: [
      { name: "id", type: "string", default: "default", help: "Session id" },
      { name: "goal", type: "string", help: "Goal ending in a visible stopping state" },
      { name: "url", type: "string", help: "URL to open" },
      {
        name: "check",
        type: "string",
        multiple: true,
        help: "Optional DOM or visual: check verified before reporting done",
      },
      { name: "value", type: "string", multiple: true, metavar: "LABEL=VALUE", help: "Typed value for Jev" },
      { name: "file", type: "string", multiple: true, metavar: "LABEL=PATH", help: "Upload file for Jev" },
      { name: "playbook", type: "string", help: "Approved playbook id" },
      { name: "param", type: "string", multiple: true, metavar: "KEY=VALUE", help: "Playbook parameter" },
      { name: "allow-draft", type: "boolean", default: false, help: "Allow trial run of a draft playbook" },
      { name: "mode", type: "string", choices: ["normal", "read_only"], help: "Safety mode" },
      { name: "allow-domain", type: "string", multiple: true, help: "Allowed hostnames" },
      { name: "allow-control", type: "string", multiple: true, help: "User-approved button name in read_only mode" },
      { name: "focus", type: "string", multiple: true, help: "Page regions to focus on" },
      { name: "skip", type: "string", multiple: true, help: "Page regions to skip" },
      { name: "read", type: "string", multiple: true, help: "Read layer kinds (text/table/list/outline/link/none)" },
      { name: "note", type: "string", help: "Guidance to continue after escalate/stuck" },
      { name: "lesson", type: "string", help: "A short fact for next time, used once the user approves it" },
      { name: "restart", type: "boolean", default: false, help: "Restart attempt from start_url" },
      { name: "human-done", type: "boolean", default: false, help: "Resume after a human step" },
      { name: "profile", type: "string", help: "Saved wiz-browser Chrome profile name" },
      { name: "auth", type: "string", help: "Saved login name for a new session" },
      { name: "headed", type: "boolean", default: false, help: "Show Chrome window" },
      { name: "engine", type: "string", help: "Browser engine override" },
      { name: "chrome", type: "string", choices: ["auto", "linux", "windows"], help: "Chrome host" },
      { name: "har", type: "string", help: "Record HTTP Archive to this path" },
      { name: "screenshots", type: "boolean", default: false, help: "Save step PNG screenshots beside log" },
      { name: "download-dir", type: "string", help: "Directory for downloaded files" },
      { name: "max-actions", type: "int", help: "Max actions per attempt" },
      { name: "close", type: "boolean", default: false, help: "Auto-close session if status is done" },
    ],
  }),
  async run(args) {
    const input: DoInput = {
      session: args.id,
      goal: args.goal,
      url: args.url,
      checkpoints: args.check?.length ? [{ expect: args.check }] : undefined,
      values: parseKv(args.value, "value"),
      files: parseKv(args.file, "file"),
      playbook: args.playbook,
      params: parseKv(args.param, "param"),
      allow_draft: Boolean(args.allow_draft),
      mode: args.mode as SessionMode | undefined,
      allow_domains: args.allow_domain?.length ? args.allow_domain : undefined,
      allow_controls: args.allow_control?.length ? args.allow_control : undefined,
      focus: args.focus?.length ? args.focus : undefined,
      skip: args.skip?.length ? args.skip : undefined,
      read: args.read?.length ? args.read : undefined,
      note: args.note,
      lesson: args.lesson,
      restart: Boolean(args.restart),
      human_done: Boolean(args.human_done),
      profile: args.profile,
      auth: args.auth,
      // Omitted, not `false`: a later call with `false` would change a headed session and be refused.
      headed: args.headed ? true : undefined,
      browser:
        args.engine ?? (args.chrome === "windows" ? "chrome:windows" : args.chrome === "linux" ? "chrome" : undefined),
      har: args.har ?? undefined,
      screenshots: args.screenshots ? true : undefined,
      download_dir: args.download_dir,
      max_actions: args.max_actions,
      close: Boolean(args.close),
    };

    const result = await executeDo(input);
    print(compactJson(result));
    return result.exit_code ?? OK;
  },
};
