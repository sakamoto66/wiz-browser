/** What an action handler works with: the Browser's page, frames, downloads and CDP calls. */

import type { Page as PlaywrightPage } from "playwright-core";
import type { Action, Page } from "../../core/types.ts";
import type { DownloadTracker } from "../downloads.ts";
import type { TargetContext } from "./target.ts";

export interface ActionContext extends TargetContext {
  page: PlaywrightPage;
  downloads: DownloadTracker;
  // biome-ignore lint/suspicious/noExplicitAny: CDP methods and results are untyped here.
  call(method: string, params?: Record<string, unknown>): Promise<any>;
  switchTab(action: Action, page: Page): Promise<void>;
}
