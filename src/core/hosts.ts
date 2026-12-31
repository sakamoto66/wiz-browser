function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function isLocalIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a = 0, b = 0] = parts;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

function mappedIpv4(name: string): string | null {
  if (!name.startsWith("::ffff:")) return null;
  const tail = name.slice(7);
  if (tail.includes(".")) return tail;
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!match) return null;
  const hi = Number.parseInt(match[1] ?? "", 16);
  const lo = Number.parseInt(match[2] ?? "", 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** A host with no meaning outside this machine or network: loopback, private ranges, link-local, `.localhost`. */
export function isLocalHostname(hostname: string): boolean {
  const name = normalizeHostname(hostname);
  if (name === "localhost" || name.endsWith(".localhost") || name === "::1" || name === "::") return true;
  if (/^fe[89ab][0-9a-f]:/.test(name) || /^f[cd][0-9a-f]{2}:/.test(name)) return true;
  const mapped = mappedIpv4(name);
  return isLocalIpv4(mapped ?? name);
}

/**
 * Whether a request may go out. A host matches itself and its subdomains; a port in the rule must match. Pages
 * without a network host (about:blank, data:, blob:) are not a way out.
 */
export function hostAllowed(url: string, allow: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return ["about:", "data:", "blob:"].includes(parsed.protocol);
  const hostname = normalizeHostname(parsed.hostname);
  // URL leaves the default port out.
  const requested = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return allow.some((rule) => {
    // An IPv6 address has colons of its own, in brackets when a port follows.
    const [, rawName = rule, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(rule) ?? [];
    const name = normalizeHostname(rawName);
    if (!name || (port && requested !== port)) return false;
    return hostname === name || hostname.endsWith(`.${name}`);
  });
}
