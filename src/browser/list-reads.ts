/** The read-only reads of lists that the scans use. Browser extends this. */

import { LIST_END, MAIN_LIST_SIGS, PAGE_CONTENT, ROWS, rowsScript } from "./scripts/index.ts";

export abstract class ListReads {
  // biome-ignore lint/suspicious/noExplicitAny: page values are untyped JSON.
  abstract evaluate(expression: string): Promise<any>;

  async rows(knownSigs: string[] = []): Promise<string[]> {
    return (await this.evaluate(knownSigs.length ? rowsScript(knownSigs) : ROWS)) ?? [];
  }

  async rowsAhead(knownSigs: string[] = []): Promise<{ rows: string[]; reach: number }> {
    return (await this.evaluate(rowsScript(knownSigs, true))) ?? { rows: [], reach: 0 };
  }

  async mainListSigs(): Promise<string[]> {
    return (await this.evaluate(MAIN_LIST_SIGS)) ?? [];
  }

  async pageContent(): Promise<string | null> {
    return (await this.evaluate(PAGE_CONTENT)) ?? null;
  }

  async listEnd(): Promise<number | null> {
    return (await this.evaluate(LIST_END)) ?? null;
  }
}
