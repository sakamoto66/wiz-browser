/** Upload paths the host agent may name: inside the workspace and not a common secret file. */

import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { CliExit } from "../commands/context.ts";

const SECRET_FILE = /(^\.env(\.|$)|id_rsa|id_ed25519|\.pem$|\.key$|credentials|secrets?\.json$)/i;
const AUTH_STATE_PATH = /(?:^|[\\/])\.wiz-browser[\\/]state[\\/]auth(?:[\\/]|$)/i;

/** Ensures an upload path exists, is inside the current workspace, and is not a common secret file. */
export function validateUploadPath(rawPath: string, cwd = process.cwd()): string {
  if (!rawPath?.trim()) throw new CliExit("Upload file path must be a non-empty path.");
  const abs = resolve(cwd, rawPath);
  if (!existsSync(abs)) throw new CliExit(`Upload file not found: ${rawPath}`);
  const root = realpathSync(cwd);
  const real = realpathSync(abs);
  const rel = relative(root, real);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CliExit(`Upload file must be inside the current working directory: ${rawPath}`);
  }
  if (!statSync(real).isFile()) {
    throw new CliExit(`Upload path must be a regular file: ${rawPath}`);
  }
  if (SECRET_FILE.test(basename(real)) || AUTH_STATE_PATH.test(real)) {
    throw new CliExit(`Refusing to upload potential secret file: ${basename(real)}`);
  }
  return real;
}
