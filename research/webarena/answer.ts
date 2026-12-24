/** The FinalAgentResponse a host was asked to end its last message with. */

import { validateAgentResponse } from "./response.ts";

function objectOf(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The index of the brace that closes the object opened at `open`, skipping braces inside JSON strings; -1 if none. */
function closeOf(text: string, open: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The top-level JSON objects in the text, in order: a fenced block, a bare line, a multi-line object, or one after
 * prose all count. An object that parses is not searched again, so a task_type nested inside another object is not
 * taken as an answer.
 */
function objectsIn(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let open = text.indexOf("{");
  while (open !== -1) {
    const close = closeOf(text, open);
    const value = close === -1 ? null : objectOf(text.slice(open, close + 1));
    if (value) {
      found.push(value);
      open = text.indexOf("{", close + 1);
    } else {
      open = text.indexOf("{", open + 1);
    }
  }
  return found;
}

/**
 * The response in the host's last message: the last JSON object with task_type that is a valid response. Null when
 * there is none; no response is then written, and the task scores as failed. Fields the response may not hold are
 * dropped, since the host, unlike a command, cannot be asked again.
 */
export function answerOf(said: string) {
  const candidates = objectsIn(said).filter((value) => "task_type" in value);
  for (const value of candidates.reverse()) {
    const taskType = String(value.task_type);
    const status = String(value.status);
    const retrieves = taskType.trim().toUpperCase() === "RETRIEVE" && status.trim().toUpperCase() === "SUCCESS";
    try {
      return validateAgentResponse({
        taskType,
        status,
        retrievedDataRaw: retrieves ? JSON.stringify(value.retrieved_data ?? null) : null,
        errorDetails: null,
      });
    } catch {
      // Not a valid response: an earlier object may still be one.
    }
  }
  return null;
}
