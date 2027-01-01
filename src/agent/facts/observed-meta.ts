/** The stage-0 observation meta a candidate summary shows Jev: link kind, form, method, and row identifiers. */

import type { Action } from "../../core/types.ts";

const SECRET_PARAM_WORDS = new Set([
  "token",
  "key",
  "sig",
  "signature",
  "secret",
  "password",
  "auth",
  "session",
  "code",
]);

// A parameter name is secret-named when one of its words is: `access_token` and `apiKey` are, `monkey` and
// `author` are not. Substring matching alone would mask the latter, so names are split on word boundaries.
function isSecretParamName(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName.replace(/\+/g, " "));
  } catch {
    // An undecodable name is matched as written.
  }
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word) => SECRET_PARAM_WORDS.has(word));
}

// The summary's row link masks secret-named query values; the observed row_link itself is unchanged.
function maskSecretParams(link: string): string {
  const at = link.indexOf("?");
  if (at < 0) return link;
  const query = link.slice(at + 1);
  if (!query) return link;
  const masked = query.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq <= 0 || !isSecretParamName(part.slice(0, eq))) return part;
    return `${part.slice(0, eq)}=***`;
  });
  return `${link.slice(0, at)}?${masked.join("&")}`;
}

// What tells same-named controls apart. It is page text, so the code's own word checks leave it out.
// Row identifiers join the summary only when another control shares the role and label.
export function observedMeta(action: Action, showRow: boolean): string[] {
  const meta: string[] = [];
  if (action.href_kind) meta.push(`href=${String(action.href_kind)}`);
  if (action.form) meta.push(`form=${JSON.stringify(String(action.form).slice(0, 40))}`);
  if (action.method) meta.push(`method=${String(action.method)}`);
  if (showRow && action.row_heading) meta.push(`row=${JSON.stringify(String(action.row_heading).slice(0, 60))}`);
  if (showRow && action.row_link) {
    // Long paths differ at the end (an id, a query), so both ends are kept.
    const link = maskSecretParams(String(action.row_link));
    const shown = link.length > 80 ? `${link.slice(0, 39)}…${link.slice(-40)}` : link;
    meta.push(`row_link=${JSON.stringify(shown)}`);
  }
  return meta;
}
