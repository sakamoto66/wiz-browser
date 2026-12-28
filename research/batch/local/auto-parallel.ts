/**
 * Adaptive concurrency controller for `research/batch.ts`: starts conservatively at `MAX_RUNNING` and scales out
 * one slot at a time (after warmup and cooldown) when Linux `MemAvailable` and memory PSI show headroom, or scales
 * in softly (never killing in-flight runs) when memory tightens. Explicit `--parallel N` keeps concurrency fixed.
 */

import { readFileSync } from "node:fs";

const GIB = 1024 ** 3;
const RESERVE_BYTES = 1.5 * GIB;
const DEFAULT_TASK_BYTES = 1.2 * GIB;
const PSI_SCALE_OUT_MAX = 5;
const PSI_SCALE_IN_MIN = 10;
const SCALE_OUT_COOLDOWN_MS = 30_000;
const SCALE_IN_COOLDOWN_MS = 5_000;
export const AUTO_PARALLEL_POLL_MS = 2_000;

export interface MemorySnapshot {
  /** Bytes available without swapping (`/proc/meminfo` `MemAvailable`); null when unavailable. */
  availableBytes: number | null;
  /** Linux memory PSI `some avg10` percentage (0..100); null when unavailable. */
  psiSomeAvg10: number | null;
}

export function parseMemAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

export function parsePsiSomeAvg10(psi: string): number | null {
  const match = /^some\s+.*avg10=(\d+(?:\.\d+)?)/m.exec(psi);
  return match ? Number(match[1]) : null;
}

/** Reads Linux `MemAvailable` and memory PSI; returns nulls cleanly on unsupported OS/environments. */
export function readMemorySnapshot(): MemorySnapshot {
  let availableBytes: number | null = null;
  let psiSomeAvg10: number | null = null;
  try {
    availableBytes = parseMemAvailable(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    availableBytes = null;
  }
  try {
    psiSomeAvg10 = parsePsiSomeAvg10(readFileSync("/proc/pressure/memory", "utf8"));
  } catch {
    psiSomeAvg10 = null;
  }
  return { availableBytes, psiSomeAvg10 };
}

export interface ScaleDecision {
  action: "out" | "in";
  from: number;
  to: number;
  reason: string;
}

export interface AutoParallelOptions {
  initial: number;
  max: number;
  min?: number;
  startedAt: number;
  reserveBytes?: number;
  taskBytes?: number;
  psiScaleOutMax?: number;
  psiScaleInMin?: number;
  scaleOutCooldownMs?: number;
  scaleInCooldownMs?: number;
}

const gib = (bytes: number | null): string => (bytes === null ? "n/a" : `${(bytes / GIB).toFixed(2)}GiB`);
const psiText = (psi: number | null): string => (psi === null ? "n/a" : `${psi.toFixed(1)}%`);

export function formatScaleEvent(decision: ScaleDecision, active: number, snapshot: MemorySnapshot): string {
  return (
    `SCALE ${decision.action} ${decision.from}->${decision.to} (active=${active} ` +
    `avail=${gib(snapshot.availableBytes)} psi=${psiText(snapshot.psiSomeAvg10)}): ${decision.reason}`
  );
}

/**
 * AIMD-style concurrency target:
 * - Starts at `initial`, bounded within `[min, max]`.
 * - Scales in quickly (never killing running tasks) when `MemAvailable < reserve` or PSI `some avg10 >= psiScaleInMin`.
 * - Scales out slowly (+1 at a time) only when `active >= target`, `queuedCount > 0`, headroom exceeds `reserve + taskBytes`,
 *   PSI is low, and cooldown since batch start / last scale action has elapsed.
 */
export class AutoParallelController {
  readonly min: number;
  readonly max: number;
  readonly reserveBytes: number;
  readonly taskBytes: number;
  readonly psiScaleOutMax: number;
  readonly psiScaleInMin: number;
  readonly scaleOutCooldownMs: number;
  readonly scaleInCooldownMs: number;

  target: number;
  private lastScaleOutAt: number;
  private lastScaleInAt: number | null = null;

  constructor(options: AutoParallelOptions) {
    this.min = Math.max(1, options.min ?? 1);
    this.max = Math.max(this.min, options.max);
    this.target = Math.max(this.min, Math.min(options.initial, this.max));
    this.reserveBytes = options.reserveBytes ?? RESERVE_BYTES;
    this.taskBytes = options.taskBytes ?? DEFAULT_TASK_BYTES;
    this.psiScaleOutMax = options.psiScaleOutMax ?? PSI_SCALE_OUT_MAX;
    this.psiScaleInMin = options.psiScaleInMin ?? PSI_SCALE_IN_MIN;
    this.scaleOutCooldownMs = options.scaleOutCooldownMs ?? SCALE_OUT_COOLDOWN_MS;
    this.scaleInCooldownMs = options.scaleInCooldownMs ?? SCALE_IN_COOLDOWN_MS;
    // Wait one cooldown before the first scale-out so initial tasks finish ramping up memory.
    this.lastScaleOutAt = options.startedAt;
  }

  decide(active: number, queuedCount: number, now: number, snapshot: MemorySnapshot): ScaleDecision | null {
    const lowMem = snapshot.availableBytes !== null && snapshot.availableBytes < this.reserveBytes;
    const highPsi = snapshot.psiSomeAvg10 !== null && snapshot.psiSomeAvg10 >= this.psiScaleInMin;
    if (lowMem || highPsi) {
      if (
        this.target > this.min &&
        (this.lastScaleInAt === null || now - this.lastScaleInAt >= this.scaleInCooldownMs)
      ) {
        const from = this.target;
        this.target -= 1;
        this.lastScaleInAt = now;
        const reason = lowMem
          ? `MemAvailable ${gib(snapshot.availableBytes)} < ${gib(this.reserveBytes)}`
          : `PSI some avg10 ${psiText(snapshot.psiSomeAvg10)} >= ${this.psiScaleInMin}%`;
        return { action: "in", from, to: this.target, reason };
      }
      return null;
    }

    if (queuedCount <= 0 || active < this.target || this.target >= this.max) return null;
    if (snapshot.availableBytes === null) return null;
    if (now - this.lastScaleOutAt < this.scaleOutCooldownMs) return null;
    if (this.lastScaleInAt !== null && now - this.lastScaleInAt < this.scaleOutCooldownMs) return null;
    if (snapshot.psiSomeAvg10 !== null && snapshot.psiSomeAvg10 >= this.psiScaleOutMax) return null;
    const needed = this.reserveBytes + this.taskBytes;
    if (snapshot.availableBytes <= needed) return null;

    const from = this.target;
    this.target += 1;
    this.lastScaleOutAt = now;
    return {
      action: "out",
      from,
      to: this.target,
      reason: `MemAvailable ${gib(snapshot.availableBytes)} > ${gib(needed)}`,
    };
  }
}
