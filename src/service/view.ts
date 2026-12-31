/** The parts of the page a `browser_do` call asks Jev to focus on, skip or read. */

import type { ViewChoice } from "../browser/index.ts";
import type { DoInput } from "./types.ts";

export function buildView(input: DoInput): ViewChoice | null {
  const view: ViewChoice = {};
  if (input.focus?.length) view.focus = input.focus;
  if (input.skip?.length) view.skip = input.skip;
  if (input.read?.length && !input.read.includes("none")) view.read = input.read;
  return Object.keys(view).length ? view : null;
}
