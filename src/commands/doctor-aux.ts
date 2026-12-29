/**
 * Auxiliary LLM checks for `wiz-browser doctor`: validates aux.json (schema, defaults, `${VAR}` availability)
 * and, with `--aux NAME`, sends a minimal live probe to verify connectivity without printing secrets.
 */

import { probeAuxModel } from "../agent/aux-client.ts";
import { expandAuxModel, loadAuxConfig, resolveAuxModel } from "../agent/aux-config.ts";
import type { DoctorCheck } from "./doctor-browser.ts";

/** Test seam so unit tests can stub live `--aux NAME` probes without network calls. */
export const auxDoctorProbes: { fetchFn?: typeof fetch } = {};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A broken aux.json or invalid default/env reference fails; an unset `${VAR}` on an entry warns. */
export function checkAuxConfig(): DoctorCheck {
  try {
    const config = loadAuxConfig();
    // Validate both aux.json defaults and any WIZ_BROWSER_AUX / WIZ_BROWSER_AUX_VISION env overrides.
    resolveAuxModel("llm", undefined, {}, config);
    resolveAuxModel("vision", undefined, {}, config);
    resolveAuxModel("llm", undefined, process.env, config);
    resolveAuxModel("vision", undefined, process.env, config);

    if (!config.entries.size) {
      return { name: "aux", status: "INFO", detail: "no aux.json (auxiliary LLM disabled)" };
    }
    const problems: string[] = [];
    const listed = [...config.entries].map(([name, { def, source }]) => {
      try {
        expandAuxModel(def, process.env);
      } catch (error) {
        problems.push(`${name}: ${message(error)}`);
      }
      const tags = [def.protocol, def.model, ...(def.vision ? ["vision"] : []), source].join(", ");
      return `${name} (${tags})`;
    });
    const defaults = [
      config.fallback ? `default ${config.fallback}` : null,
      config.visionFallback ? `default_vision ${config.visionFallback}` : null,
    ].filter(Boolean);
    const detail = `${listed.join("; ")}${defaults.length ? `; ${defaults.join("; ")}` : ""}`;
    return problems.length
      ? { name: "aux", status: "WARN", detail: `${detail}. Missing env: ${problems.join("; ")}` }
      : { name: "aux", status: "OK", detail };
  } catch (error) {
    return { name: "aux", status: "FAIL", detail: message(error), fix: "Fix aux.json or WIZ_BROWSER_AUX*." };
  }
}

/** Sends a minimal probe to the named aux.json model without exposing API keys or expanded headers. */
export async function checkLiveAux(name: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let resolved: ReturnType<typeof resolveAuxModel>;
  try {
    resolved = resolveAuxModel("llm", { aux: name });
    if (!resolved) {
      return [
        {
          name: "aux_probe",
          status: "FAIL",
          detail: `"${name}" disables aux; pass a model name defined in aux.json`,
          fix: "Pass a model name from aux.json to --aux.",
        },
      ];
    }
    expandAuxModel(resolved.def, process.env);
    checks.push({
      name: "aux_model",
      status: "OK",
      detail: `${resolved.name} (${resolved.def.protocol}, ${resolved.def.model}, vision=${Boolean(resolved.def.vision)})`,
    });
  } catch (error) {
    return [
      {
        name: "aux_model",
        status: "FAIL",
        detail: message(error),
        fix: "Check aux.json and required environment variables.",
      },
    ];
  }

  try {
    const res = await probeAuxModel(name, { fetchFn: auxDoctorProbes.fetchFn });
    if (!res.ok) {
      checks.push({
        name: "aux_probe",
        status: "FAIL",
        detail: `${res.error ?? "request failed"} (${res.latency_ms}ms)`,
        fix: "Verify the model id, endpoint url, protocol, and API key environment variable.",
      });
      return checks;
    }
    const tokens =
      res.inputTokens !== undefined || res.outputTokens !== undefined
        ? `, tokens=${res.inputTokens ?? 0}/${res.outputTokens ?? 0}`
        : "";
    checks.push({
      name: "aux_probe",
      status: "OK",
      detail: `responded in ${res.latency_ms}ms${tokens}`,
    });
  } catch (error) {
    checks.push({
      name: "aux_probe",
      status: "FAIL",
      detail: message(error),
      fix: "Verify network access and aux.json configuration.",
    });
  }
  return checks;
}
