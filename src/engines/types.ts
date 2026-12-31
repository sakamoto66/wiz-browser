/** What an engine is: how it starts, stops, attaches, and what capabilities it supports. */

import type { Driver } from "../browser/driver.ts";
import type { PageClosedInfo, ViewChoice, Viewport } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import type { State } from "../storage/state.ts";

export interface StartOptions {
  headed: boolean;
  profile: string | null;
  /** How long the browser may take to start. */
  startupMs: number;
  /** Resolved page viewport for the session. */
  viewport?: Viewport;
  /** Optional abort signal to cancel startup and tear down spawned resources early. */
  signal?: AbortSignal;
}

interface EngineCapabilities {
  /** Takes files of this machine for upload. */
  files: boolean;
  /** Saves downloads to this machine (a remote browser needs `remote_tmp_dir`). */
  downloads: boolean;
  /** Can keep a run inside a service's allowed_domains. A run that has them is refused without it. */
  allowedDomains: boolean;
  /**
   * One CDP endpoint serves many sessions in parallel, each in its own context: a remote `url`, or a local
   * definition with a `url` (a Chrome started elsewhere). Absent: every session has a browser of its own.
   */
  sharedContext?: boolean;
}

export interface Engine {
  /** The browser's name. */
  id: string;
  /** How output names it ("Lightpanda", "linux Chrome", "windows Chrome"). */
  label: string;
  capabilities: EngineCapabilities;
  /** Chrome on the Windows side of WSL, which cannot save to Linux paths. */
  windows?: true;
  /** The folder of its saved profiles. Absent: it has none. */
  profilesRoot?(): string;
  start(options: StartOptions): Promise<State>;
  stop(state: State): Promise<void>;
  /**
   * Connects to an already started session browser of this engine. A local Chrome that cannot be connected to because
   * of tabs that never loaded closes them and calls onStuckTabsClosed.
   */
  attach(
    state: State,
    url: string | null,
    view?: ViewChoice | null,
    onStuckTabsClosed?: (count: number) => void,
    onPageClosed?: (info: PageClosedInfo) => void,
    sessionId?: string,
    /** false: the tab the run ends on is not remembered for the session. */
    rememberTab?: boolean,
    /**
     * true (a persistent runtime, and doctor): take a fresh context of the shared endpoint for this session instead of
     * its default one, so parallel sessions on one CDP do not share pages or storage.
     */
    sharedContext?: boolean,
  ): Promise<Driver>;
}

/** Engines without a window have nothing to sign in in, and no saved profile: fail rather than drop the ask quietly. */
export function rejectWindowAndProfile(name: string, options: { headed: boolean; profile: string | null }): void {
  if (options.profile) throw new SessionError(`${name} has no saved profile. Use a session without \`profile\``);
  if (options.headed) throw new SessionError(`${name} has no window, so \`headed\` is not available`);
}
