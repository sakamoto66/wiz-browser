/** What every engine that runs a local process needs: finding binaries, watching and ending children, waiting on ports and sockets. */

import { type ChildProcess, execFileSync } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { delimiter, join } from "node:path";
import { sleep } from "../core/format.ts";
import { isFile } from "../core/fs.ts";

export { isFile };

export function run(command: string, args: string[], options: { cwd?: string; timeout?: number } = {}): string {
  return execFileSync(command, args, { ...options, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
}

export function which(command: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = join(dir, command);
    if (dir && isFile(file)) return file;
  }
  return null;
}

/** Browser processes this process started. Only these can be watched for exit directly. */
export const children = new Map<number, ChildProcess>();

export function childExited(pid: number): boolean | null {
  const child = children.get(pid);
  if (!child) return null;
  return child.exitCode !== null || child.signalCode !== null;
}

export function alive(pid: number): boolean {
  const own = childExited(pid);
  if (own !== null) return !own;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function exited(pid: number, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(50);
  }
  return false;
}

export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Whether a Chrome answers on this debugging port. */
export async function reachable(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** SIGTERM to a detached child's process group, then SIGKILL if it is still there after graceMs. */
export async function terminateProcessGroup(pid: number, graceMs = 2000): Promise<void> {
  if (!(pid > 1)) return; // kill(-0) and kill(-1) would end this process's own group, or everything.
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  if (!(await exited(pid, graceMs))) {
    // A browser slow to exit (a loaded machine) is still writing into its folder: end it, or the folder cannot go.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    await exited(pid, 2000);
  }
}
