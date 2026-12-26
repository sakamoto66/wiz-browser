/**
 * Session & browser lifecycle runtime shared by MCP (in-process persistent drivers) and CLI (attach per command).
 * The state and the behaviour live in the session-* modules; this file sets the default policy, holds the
 * policy/recorder and playbook gates, and re-exports the names the rest of the code imports from here.
 */

import { CliExit, deps, getContext, type Hooks, initDefaultHelper, initDefaultPolicy } from "../commands/context.ts";
import { Recorder } from "../core/metrics.ts";
import { type Policy, PolicyError } from "../core/types.ts";
import { createHelperFromEnv } from "../policies/helper.ts";
import { JevPolicy } from "../policies/jev.ts";
import { loadPlaybook, notFoundMessage, type Playbook } from "../storage/playbook.ts";
import { canWriteRecorder } from "./session-ops.ts";

export { compactElements, compactPageText } from "./observe-format.ts";
export { defaultLog, harPathForLog, sessionArtifacts } from "./session-artifacts.ts";
export {
  attachDriver,
  closeAllPersistentSessions,
  detachPersistentDriver,
  resolveEngine,
} from "./session-drivers.ts";
export { acquirePersistentLock, orphanedSessionIds, releasePersistentLockIfUnused } from "./session-locks.ts";
export {
  abortSessionForShutdown,
  registerPendingOpening,
  runSessionOp,
  throwIfOpAborted,
  waitForNonClosingSessionOps,
} from "./session-ops.ts";
export {
  abortInteractiveOps,
  allPagesClosedFor,
  enablePersistentMode,
  forgetAllPagesClosed,
  getActiveSessionOpIds,
  getPendingOpeningIds,
  isPersistentMode,
  isSessionClosing,
  liveDriverFor,
  liveSessionIds,
  markAllPagesClosed,
  markCloseQueued,
  markSessionClosing,
  registerInteractiveAbort,
} from "./session-registry.ts";
export { requireActiveSession, saveActiveSession, useSession } from "./session-use.ts";
export { validateUploadPath } from "./upload-path.ts";

initDefaultPolicy((options) => new JevPolicy(options));
initDefaultHelper((options) => createHelperFromEnv(options));

export function jevDiagnostic(error: Error): { jev?: Record<string, unknown> } {
  return error instanceof PolicyError && error.diagnostic ? { jev: error.diagnostic } : {};
}

function createPolicy(signal?: AbortSignal): Policy {
  return deps.policy(signal ? { signal } : undefined);
}

/** Runs `fn` with a fresh policy and log Recorder, guaranteeing cleanup in `finally`. */
export async function withPolicyRecorder<T>(
  logPath: string,
  fn: (policy: Policy, recorder: Recorder) => Promise<T>,
  options?: { signal?: AbortSignal; sessionId?: string },
): Promise<T> {
  const policy = createPolicy(options?.signal);
  const recorder = new Recorder(logPath, canWriteRecorder(options?.signal, options?.sessionId));
  try {
    return await fn(policy, recorder);
  } finally {
    recorder.close();
    await policy.close?.();
  }
}

/** Loads a playbook by id and enforces draft-approval and optional production read-only gates. */
export function loadCheckedPlaybook(
  id: string,
  options: { allowDraft?: boolean; draftMessage: string; production?: boolean },
): Playbook {
  const pb = loadPlaybook(id);
  if (!pb) throw new CliExit(notFoundMessage("Playbook", id));
  if (pb.status !== "approved" && !options.allowDraft) {
    throw new CliExit(options.draftMessage.replace("{id}", pb.id));
  }
  if (options.production && pb.mode !== "read_only") {
    throw new CliExit(`Playbook "${pb.id}" is not read_only and is refused with production=true.`);
  }
  return pb;
}

export function getHooks(override?: Hooks): Hooks {
  return override ?? getContext().hooks;
}
