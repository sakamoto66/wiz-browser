/**
 * Phase 1 entry point: trains approved Playbooks from verified task runs (`first_ok` / `oracle_ok` + Stage 2 `facts`).
 * Not shipped in the npm package. Run from the repository root:
 *   node research/train-playbooks.ts --tasks A,B --out runs/train/NAME [--playbooks-out research/playbooks]
 *     [--agent claude|codex|agy|opencode|pi] [--model MODEL] [--full] [--max-oracle-retries 1] [--facts on|off] [--shared-browser]
 */

import { pathToFileURL } from "node:url";
import { trainPlaybooks } from "./train/cli.ts";

export { trainPlaybooks } from "./train/cli.ts";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await trainPlaybooks(process.argv.slice(2));
}
