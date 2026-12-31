/** What a check needs beyond the observation it is given: downloads that ended late, and the text outside the view. */

import type { Driver } from "../browser/driver.ts";
import type { Downloaded, Page } from "../core/types.ts";
import { seenWhole } from "./helpers.ts";
import type { Expectation } from "./types.ts";

/** Adds the downloads that ended since the last action: a slow one ends after the call that started it. */
export async function takeLateDownloads(
  driver: Driver,
  checks: Array<{ parsed: Expectation }>,
  downloads: Downloaded[] | undefined,
): Promise<void> {
  if (!checks.some(({ parsed }) => parsed.kind === "downloaded")) return;
  downloads?.push(...((await driver.takeDownloads?.()) ?? []));
}

/** The page with the text beyond what is shown, for a model that is asked about the whole page. */
export function withWholeText(page: Page): Page {
  const texts = Object.values((page.region_texts ?? {}) as Record<string, string>);
  return texts.length && !seenWhole({ ...page, read: undefined })
    ? { ...page, read: { ...page.read, text: [page.read?.text ?? [], ...texts].flat().join("\n") } }
    : page;
}
