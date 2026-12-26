/** Remembers page states, so presses that keep leading around in a circle (or nowhere) are not chosen again. */

import type { Action, Page } from "../core/types.ts";

// One repeat is allowed: a menu page is often passed again on the way to a control not tried yet.
const LAPS = 2;

/** What a person would see as the same screen: the address without its query, the text and the controls' state. */
function stateKey(page: Page): string {
  const actions = (page.actions ?? []) as Action[];
  const controls = actions.map((a) => [a.kind, a.label, a.value, a.checked, a.selected, a.expanded].join(","));
  const url = String(page.url ?? "").split(/[?#]/)[0];
  return JSON.stringify([url, page.title, page.text, controls]);
}

export class CycleMemory {
  private current = "";
  private pressedSig: { sig: string; link: boolean } | null = null;
  private readonly leftBy = new Map<string, Map<string, number>>();
  private readonly dead = new Map<string, Set<string>>();

  /** The press just made. Typing, hovering and uploading are left out: repeating them changes nothing for good. */
  pressed(sig: string, action: Action): void {
    const counted = ["click", "select", "scroll", "scroll_element"].includes(String(action.kind));
    this.pressedSig = counted ? { sig, link: action.role === "link" } : null;
  }

  /** Every observed page, once per step. */
  observe(page: Page): void {
    const next = stateKey(page);
    const press = this.pressedSig;
    this.pressedSig = null;
    if (next !== this.current) {
      if (press && this.current) {
        const presses = this.leftBy.get(this.current) ?? new Map<string, number>();
        this.leftBy.set(this.current, presses.set(press.sig, (presses.get(press.sig) ?? 0) + 1));
      }
      this.current = next;
    } else if (press?.link) {
      // A link that reloads its own page goes nowhere.
      this.dead.set(next, (this.dead.get(next) ?? new Set<string>()).add(press.sig));
    }
  }

  /** The controls not to press on the current page. */
  get vetoed(): ReadonlySet<string> {
    const circled = [...(this.leftBy.get(this.current) ?? [])].filter(([, laps]) => laps >= LAPS).map(([sig]) => sig);
    return new Set([...circled, ...(this.dead.get(this.current) ?? [])]);
  }
}
