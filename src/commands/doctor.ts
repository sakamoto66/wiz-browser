/**
 * Read-only environment diagnostic command (`wiz-browser doctor`).
 * Checks Node, Chrome, TYPESAFE_API_KEY, playbooks, and site memory without calling paid APIs unless `--vision` is passed.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Args } from "../args.ts";
import { isDir, packageVersion } from "../core/fs.ts";
import { PolicyError } from "../core/types.ts";
import * as workspace from "../core/workspace.ts";
import { checkWindowsChrome, probes as chromeProbes, listProfiles } from "../engines/chrome.ts";
import { shellProbe } from "../engines/headless-shell.ts";
import { browserNames, defaultChromeEngine } from "../engines/index.ts";
import { which } from "../engines/process.ts";
import { JevPolicy } from "../policies/jev.ts";
import * as auth from "../storage/auth.ts";
import { SiteMemory } from "../storage/memory.ts";
import { brokenPlaybooks, listPlaybooks, listSites } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { deps, FAILED, initDefaultPolicy, OK, print } from "./context.ts";
import { checkAuxConfig, checkLiveAux } from "./doctor-aux.ts";
import { checkBrowsers, checkLiveBrowser, type DoctorCheck } from "./doctor-browser.ts";

const MIN_NODE_MAJOR = 22;
initDefaultPolicy((options) => new JevPolicy(options));

/** Builds a valid 320x320 PNG (Jev requires 280..1568px per side) with a centered blue square for `--vision`. */
function makeProbePngDataUri(): string {
  const w = 320;
  const h = 320;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 3 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const inSquare = x >= 110 && x < 210 && y >= 110 && y < 210;
      const off = rowStart + 1 + x * 3;
      raw[off] = inSquare ? 37 : 255;
      raw[off + 1] = inSquare ? 99 : 255;
      raw[off + 2] = inSquare ? 235 : 255;
    }
  }
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const kind = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
    return Buffer.concat([len, kind, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

export interface DoctorReport {
  version: string;
  ready: boolean;
  checks: DoctorCheck[];
}

/** Host probes replaced in tests so diagnostics never depend on the runner's PATH or Node binary. */
export const doctorProbes = {
  nodeVersion(): string {
    return process.versions.node;
  },
  linuxChrome(): string | null {
    return which("google-chrome");
  },
  userHome(): string {
    return homedir();
  },
};

function checkNode(): DoctorCheck {
  const raw = doctorProbes.nodeVersion();
  const major = Number.parseInt(raw.split(".")[0] ?? "", 10);
  if (Number.isFinite(major) && major >= MIN_NODE_MAJOR) {
    return { name: "node", status: "OK", detail: `v${raw} (>= ${MIN_NODE_MAJOR})` };
  }
  return {
    name: "node",
    status: "FAIL",
    detail: `v${raw} (requires Node.js ${MIN_NODE_MAJOR} or later)`,
    fix: `Install Node.js ${MIN_NODE_MAJOR} or later.`,
  };
}

function checkApiKey(): DoctorCheck {
  const key = process.env.TYPESAFE_API_KEY?.trim() ?? "";
  const model = process.env.TYPESAFE_MODEL?.trim();
  const modelLabel = model ? model : "jev-1.16.0 (default)";
  if (key.length > 0) {
    return { name: "typesafe_api_key", status: "OK", detail: `set (model: ${modelLabel})` };
  }
  return {
    name: "typesafe_api_key",
    status: "FAIL",
    detail: "not set",
    fix: "Export TYPESAFE_API_KEY in your shell profile (e.g. export TYPESAFE_API_KEY=...) and restart your coding agent.",
  };
}

function checkChrome(engine: string): { check: DoctorCheck; resolved: string | null } {
  if (engine === "chrome:windows") {
    const reason = checkWindowsChrome();
    if (reason !== null) {
      return {
        resolved: null,
        check: {
          name: "chrome",
          status: "FAIL",
          detail: `Cannot use the Windows Chrome: ${reason}`,
          fix: "Enable mirrored networking on WSL, or unset WIZ_BROWSER_ENGINE to use the Linux Chrome.",
        },
      };
    }
    const exe = chromeProbes.windowsChrome();
    if (exe) {
      return { resolved: "windows", check: { name: "chrome", status: "OK", detail: `windows (${exe})` } };
    }
    return {
      resolved: null,
      check: {
        name: "chrome",
        status: "FAIL",
        detail: "chrome.exe was not found on Windows",
        fix: "Install Google Chrome on Windows, or unset WIZ_BROWSER_ENGINE to use the Linux Chrome.",
      },
    };
  }

  const bin = doctorProbes.linuxChrome();
  if (bin) {
    return { resolved: "linux", check: { name: "chrome", status: "OK", detail: `linux (${bin})` } };
  }

  const fix = chromeProbes.onWsl()
    ? "Install google-chrome in WSL, or set WIZ_BROWSER_ENGINE=chrome:windows with networkingMode=mirrored in %USERPROFILE%\\.wslconfig."
    : "Install Google Chrome so `google-chrome` is available on PATH.";
  return { resolved: null, check: { name: "chrome", status: "FAIL", detail: "google-chrome was not found", fix } };
}

/** Null when WIZ_BROWSER_ENGINE is unset or names a browser. A browsers.json that cannot be read has a check of its own. */
function checkEngineName(): DoctorCheck | null {
  const name = process.env.WIZ_BROWSER_ENGINE;
  if (!name) return null;
  let names: string[];
  try {
    names = browserNames();
  } catch {
    return null;
  }
  if (names.includes(name)) return null;
  return {
    name: "engine",
    status: "FAIL",
    detail: `WIZ_BROWSER_ENGINE names an unknown browser: ${name}. Available: ${names.join(", ")}`,
    fix: "Set WIZ_BROWSER_ENGINE to one of them, or unset it.",
  };
}

function checkHeadlessShell(): DoctorCheck {
  const bin = shellProbe.binary();
  if (bin) {
    return { name: "headless_shell", status: "OK", detail: `installed (${bin})` };
  }
  return { name: "headless_shell", status: "INFO", detail: "not installed (headless runs will use Chrome)" };
}

function checkWorkspace(resolvedChrome: string | null): DoctorCheck {
  const playbooks = listPlaybooks();
  const sites = listSites();
  const approved = playbooks.filter((p) => p.status === "approved").length;
  const draft = playbooks.length - approved;
  const memoryHosts = new SiteMemory().hosts().length;
  let profiles = 0;
  if (resolvedChrome) {
    try {
      profiles = listProfiles(resolvedChrome).length;
    } catch {
      profiles = 0;
    }
  }
  const logins = auth.names().length;
  const sessions = session.active().length;
  const detail = [
    `${playbooks.length} playbook(s) (${approved} approved, ${draft} draft)`,
    `${sites.length} site(s)`,
    `${memoryHosts} remembered site(s)`,
    `${profiles} saved profile(s)`,
    `${logins} saved login(s)`,
    `${sessions} active session(s)`,
  ].join(", ");
  return { name: "workspace", status: "OK", detail };
}

const RENAMED_VARS: Record<string, string> = {
  WIZ_BROWSER_KNOWLEDGE: "WIZ_BROWSER_MEMORY",
  WIZ_BROWSER_KNOWLEDGE_USE: "WIZ_BROWSER_MEMORY_USE",
};

/** 1.0 names that 2.0 ignores without a word: environment variables and folders. Null when none is left. */
function checkLegacy(): DoctorCheck | null {
  const found: string[] = [];
  for (const key of Object.keys(process.env).sort()) {
    if (key.startsWith("WEBHAND_")) found.push(`${key} (use WIZ_BROWSER_${key.slice("WEBHAND_".length)})`);
    const renamed = RENAMED_VARS[key];
    if (renamed) found.push(`${key} (use ${renamed})`);
  }
  const folders: [string, string][] = [
    [join(doctorProbes.userHome(), ".webhand"), "~/.wiz-browser/"],
    [join(process.cwd(), ".webhand"), ".wiz-browser/"],
    [join(workspace.home(), "knowledge"), "memory/"],
  ];
  for (const [dir, to] of folders) if (isDir(dir)) found.push(`${dir} (move to ${to})`);
  if (!found.length) return null;
  return {
    name: "legacy",
    status: "WARN",
    detail: `ignored since 2.0: ${found.join("; ")}`,
    fix: "Rename or move them as in docs/guide/migration-v2.md.",
  };
}

async function checkVision(): Promise<DoctorCheck> {
  const policy = deps.policy();
  try {
    if (!policy.locateBox) {
      return { name: "jev_vision", status: "FAIL", detail: "policy does not implement locateBox" };
    }
    const res = await policy.locateBox(makeProbePngDataUri(), "Locate the blue square");
    return {
      name: "jev_vision",
      status: "OK",
      detail: `vision API responded (model: ${String(policy.config().chooser ?? "jev")}, visible=${res.visible.toFixed(2)}${res.box ? `, box=[${res.box.left.toFixed(2)},${res.box.top.toFixed(2)},${res.box.right.toFixed(2)},${res.box.bottom.toFixed(2)}]` : ""})`,
    };
  } catch (error) {
    const diag = error instanceof PolicyError && error.diagnostic?.error ? ` — ${String(error.diagnostic.error)}` : "";
    return {
      name: "jev_vision",
      status: "FAIL",
      detail: `${error instanceof Error ? error.message : String(error)}${diag}`,
      fix: "Verify TYPESAFE_API_KEY and a vision-capable model (e.g. TYPESAFE_MODEL=jev-1.16.0 or jev-latest).",
    };
  } finally {
    await policy.close?.();
  }
}

async function runDoctor(vision = false): Promise<DoctorReport> {
  const chrome = checkChrome(defaultChromeEngine()); // WIZ_BROWSER_ENGINE picks which Chrome is looked for.
  const checks: DoctorCheck[] = [
    checkNode(),
    chrome.check,
    checkHeadlessShell(),
    checkBrowsers(),
    checkAuxConfig(),
    checkApiKey(),
    checkWorkspace(chrome.resolved),
  ];
  const engine = checkEngineName();
  if (engine) checks.push(engine);
  const legacy = checkLegacy();
  if (legacy) checks.push(legacy);
  const broken = brokenPlaybooks();
  if (broken.length) {
    checks.push({
      name: "broken_playbooks",
      status: "WARN",
      detail: `not used, allowed_domains included: ${broken.join("; ")}`,
      fix: "Fix the TOML at the line shown.",
    });
  }
  if (vision) checks.push(await checkVision());
  return report(checks);
}

function report(checks: DoctorCheck[]): DoctorReport {
  return { version: packageVersion(), ready: checks.every((c) => c.status !== "FAIL"), checks };
}

/** --browser: only what that browser needs, so it works without Chrome or an API key. */
async function runBrowserCheck(name: string): Promise<DoctorReport> {
  const config = checkBrowsers();
  return report(config.status === "FAIL" ? [config] : [config, ...(await checkLiveBrowser(name))]);
}

/** --aux: only what that auxiliary model needs, so it works without Chrome or TYPESAFE_API_KEY. */
async function runAuxCheck(name: string): Promise<DoctorReport> {
  const config = checkAuxConfig();
  return report(config.status === "FAIL" ? [config] : [config, ...(await checkLiveAux(name))]);
}

export async function runDoctorCommand(args: Args): Promise<number> {
  const report = args.browser
    ? await runBrowserCheck(args.browser)
    : args.aux
      ? await runAuxCheck(args.aux)
      : await runDoctor(Boolean(args.vision));
  if (args.json) {
    print(JSON.stringify(report, null, 2));
  } else {
    print(`wiz-browser ${report.version} doctor`);
    for (const c of report.checks) {
      print(`  [${c.status.padEnd(4)}] ${c.name}: ${c.detail}`);
      if (c.fix) print(`         fix: ${c.fix}`);
    }
    const warnings = report.checks.filter((c) => c.status === "WARN").length;
    const noted = warnings ? ` (${warnings} warning${warnings > 1 ? "s" : ""})` : "";
    print(`${report.ready ? "READY" : "NOT READY"}${noted}`);
  }
  return report.ready ? OK : FAILED;
}
