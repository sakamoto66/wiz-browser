/** Gives a file to a file input. */

import { existsSync, statSync } from "node:fs";
import type { ElementHandle } from "playwright-core";
import { type Action, MutationUncertain, PolicyError, StalePage } from "../../core/types.ts";
import { frameOf } from "../frames.ts";
import { RESOLVE_TARGET } from "../scripts/index.ts";
import type { ActionContext } from "./context.ts";

/**
 * Reads what file the input was given: how many, and the first one's name and size. Many pages take the file in their
 * change handler and clear the input at once, so it is noted when the event arrives, before the page's own handlers.
 */
const NOTE_FILE = (node: Node): (() => [number, string, number]) => {
  const input = node as HTMLInputElement;
  const current = (): [number, string, number] => [
    input.files?.length ?? 0,
    input.files?.[0]?.name ?? "",
    input.files?.[0]?.size ?? -1,
  ];
  let noted: [number, string, number] = [0, "", -1];
  const note = () => {
    if (input.files?.length) noted = current();
  };
  for (const type of ["input", "change"]) input.addEventListener(type, note, { capture: true });
  return () => (input.files?.length ? current() : noted);
};

export async function uploadFile(ctx: ActionContext, action: Action, path: string | null): Promise<void> {
  if (path === null) throw new PolicyError("No file was chosen for the upload");
  if (!existsSync(path)) throw new MutationUncertain("The file to upload is gone");
  if (!action.hidden) {
    const found = (await ctx.evaluateFor(action.node, `${RESOLVE_TARGET}(${JSON.stringify(action)})`)) as {
      reason?: string;
    } | null;
    if (found === null || (found.reason && found.reason !== "covered" && found.reason !== "outside")) {
      throw new StalePage(`Target is ${found?.reason ?? "gone"}`, [`target_${found?.reason ?? "gone"}`]);
    }
  }
  const no = frameOf(action.node);
  const frame = no === 0 ? ctx.page.mainFrame() : ctx.frames.get(no);
  if (!frame || frame.isDetached()) throw new StalePage("Target changed", ["target_gone"]);
  const handle = await frame.evaluateHandle(`window.__browserLab.nodes.get(${JSON.stringify(action.node)}) ?? null`);
  const element = handle.asElement() as ElementHandle | null;
  try {
    if (!element) throw new StalePage("Target changed", ["target_gone"]);
    const given = await element.evaluateHandle(NOTE_FILE);
    await element.setInputFiles(path);
    // A browser that cannot read the path (a container without the working directory
    // mounted) accepts the call and sets no file: say so instead of reporting success.
    const received = await given.evaluate((read) => read());
    const wanted = path.split(/[\\/]/).pop() ?? path;
    if (received[0] === 0) throw new MutationUncertain("The file did not reach the page: no file is set on the input");
    if (received[1] !== wanted)
      throw new MutationUncertain(`The page holds ${received[1]}, not the file that was given`);
    // A path the browser cannot read still produces a named, empty entry.
    if (received[2] !== statSync(path).size)
      throw new MutationUncertain("The file did not reach the page: the input holds an empty file");
  } catch (error) {
    if (error instanceof StalePage || error instanceof MutationUncertain) throw error;
    throw new MutationUncertain("The upload was interrupted");
  } finally {
    await handle.dispose().catch(() => {});
  }
}
