/**
 * The session state's type and format version, in a leaf module: engines/ fill it in and session.ts keeps it
 * (includes `checks_passed?: boolean`). `browser_do` does not continue a state saved by another version: no migration.
 */

// biome-ignore lint/suspicious/noExplicitAny: the session state is a JSON document shared by every command.
export type State = Record<string, any>;

/** Format version of the session state JSON. Bump when saved fields change meaning, not when fields are added. */
export const STATE_VERSION = 1;
