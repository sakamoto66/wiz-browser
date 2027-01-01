/** Unit tests for unified Playbooks, Site Profiles (`_site.toml`), distillation, migration, and 1.0 bug fixes. */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { PlaybookError } from "../src/core/errors.ts";
import { parsePlaybookFile } from "../src/storage/playbook/format.ts";
import {
  approvePlaybook,
  approveSite,
  distillFromHistory,
  distillFromLog,
  fillParams,
  listPlaybooks,
  listSites,
  loadCheckRecord,
  loadPlaybook,
  loadSite,
  matchPlaybooks,
  requiredParams,
  resolvePlaybookUrl,
  saveCheckRecord,
  savePlaybook,
  saveSite,
  siteForPlaybook,
  validatePlaybookId,
  validateSiteId,
} from "../src/storage/playbook.ts";
import { finalCheckpoint, inDirectory, tmpPath } from "./helpers.ts";

test("savePlaybook, project-over-user precedence, and approvePlaybook work cleanly", () => {
  const cwd = tmpPath();
  mkdirSync(cwd, { recursive: true });

  const userPb = savePlaybook(
    {
      id: "shop/search",
      title: "User search",
      status: "draft",
      domains: ["shop.test"],
      start_url: "https://shop.test/search",
      mode: "normal",
      facts: ["User fact"],
      params: { q: "Query" },
      steps: ["Search {q}"],
      step_specs: [
        ...["Search {q}"].map((what) => ({ what, actor: "agent" as const })),
        finalCheckpoint(["text:Results"]),
      ],
    },
    "user",
    cwd,
  );
  expect(userPb.status).toBe("draft");
  expect(userPb.scope).toBe("user");

  // Project playbook with same id overrides user playbook
  const projPb = savePlaybook(
    {
      id: "shop/search",
      title: "Project search",
      status: "draft",
      domains: ["shop.test"],
      allowed_domains: ["shop.test"],
      focus: ["main"],
      skip: ["footer"],
      start_url: "https://shop.test/search",
      mode: "read_only",
      facts: ["Project fact"],
      params: { q: "Query" },
      steps: ["Search {q}"],
      step_specs: [
        ...["Search {q}"].map((what) => ({ what, actor: "agent" as const })),
        finalCheckpoint(["text:Results"]),
      ],
    },
    "project",
    cwd,
  );
  expect(projPb.scope).toBe("project");
  expect(listPlaybooks(cwd)).toHaveLength(1);
  expect(loadPlaybook("shop/search", cwd)?.title).toBe("Project search");

  // Draft playbooks are never auto-matched until approved
  expect(matchPlaybooks("https://shop.test/search", "Search query", cwd).matched).toBeNull();

  const approved = approvePlaybook("shop/search", cwd);
  expect(approved.status).toBe("approved");
  expect(approved.allowed_domains).toEqual(["shop.test"]);
  expect(approved.focus).toEqual(["main"]);
  expect(approved.skip).toEqual(["footer"]);
  const matched = matchPlaybooks("https://shop.test/search", "Project search query", cwd);
  expect(matched.matched?.id).toBe("shop/search");
  expect(matched.domainFacts).toEqual(["Project fact"]);
  expect(matched.allowedDomains).toEqual(["shop.test"]);
});

test("Site profiles (_site.toml) support CRUD, precedence, approval, and validation without appearing in listPlaybooks", () => {
  const cwd = tmpPath();
  mkdirSync(cwd, { recursive: true });

  const userSite = saveSite(
    {
      site: "shop",
      title: "User Shop",
      description: "User description",
      status: "draft",
      base_url: "https://shop.test/",
      domains: ["shop.test"],
      pages: [{ url: "https://shop.test/items", purpose: "Items" }],
      facts: ["User site fact"],
    },
    "user",
    cwd,
  );
  expect(userSite.status).toBe("draft");

  saveSite(
    {
      site: "shop",
      title: "Project Shop",
      description: "Project description",
      status: "draft",
      base_url: "https://shop.test/",
      domains: ["shop.test"],
      viewport: "1440x900",
      login: { required: true, url: "https://shop.test/login" },
      pages: [{ url: "https://shop.test/items", purpose: "Items" }],
      facts: ["Project site fact"],
    },
    "project",
    cwd,
  );
  expect(listSites(cwd)).toHaveLength(1);
  expect(loadSite("shop", cwd)?.title).toBe("Project Shop");
  expect(listPlaybooks(cwd)).toHaveLength(0);

  savePlaybook(
    {
      id: "shop/buy",
      title: "Buy item",
      status: "draft",
      domains: ["shop.test"],
      start_url: "https://shop.test/items",
      mode: "normal",
      facts: ["Playbook fact"],
      params: {},
      steps: ["Click Buy"],
    },
    "project",
    cwd,
  );
  const pb = loadPlaybook("shop/buy", cwd);
  expect(pb).not.toBeNull();
  if (!pb) throw new Error("missing shop/buy");
  expect(siteForPlaybook(pb, cwd)?.site).toBe("shop");
  expect(listPlaybooks(cwd)).toHaveLength(1);

  expect(matchPlaybooks("https://shop.test/", "Browse", cwd).matchedSite).toBeNull();
  const approvedSite = approveSite("shop", cwd);
  expect(approvedSite.status).toBe("approved");
  expect(approvedSite.login?.required).toBe(true);

  const matched = matchPlaybooks("https://shop.test/", "Browse", cwd);
  expect(matched.matchedSite?.site).toBe("shop");
  expect(matched.domainFacts).toEqual(["Project site fact"]);
  expect(matched.viewport).toBe("1440x900");
  expect(matched.allowedDomains).toEqual([]);

  expect(() => validatePlaybookId("shop/_site")).toThrow(PlaybookError);
  expect(() => validateSiteId("_site")).toThrow(PlaybookError);
  expect(() => validateSiteId("bad/site")).toThrow(PlaybookError);
});

test("1.0 fixes: domains vs allowed_domains separation, param-safe auto-match, subdir projectRoot, and local file:// URLs", async () => {
  const project = tmpPath();
  execFileSync("git", ["init", "-q", project]); // Outside home, a project is looked for up to the git root.
  const sub = join(project, "nested", "dir");
  mkdirSync(join(project, "fixtures"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  const localHtml = join(project, "fixtures", "app.html");
  writeFileSync(localHtml, "<h1>Local</h1>");

  // Save from project root with inferred domains (no explicit allowed_domains) and a required {item} param
  saveSite(
    {
      site: "localapp",
      title: "Local App",
      description: "Local fixture",
      status: "approved",
      base_url: "fixtures/app.html?mode=1",
      domains: [],
      pages: [{ url: "fixtures/app.html", purpose: "Home" }],
      facts: ["Local date is DD/MM/YYYY"],
    },
    "project",
    project,
  );
  savePlaybook(
    {
      id: "localapp/find",
      title: "Find {item}",
      status: "approved",
      domains: [],
      start_url: "fixtures/app.html?mode=1",
      mode: "normal",
      facts: ["Click Find after typing"],
      params: { item: "Item name" },
      steps: ["Fill Search with {item}", "Click Find"],
    },
    "project",
    project,
  );

  // Bug #3: discovering playbooks/sites from nested subdirectory uses workspace.projectRoot
  await inDirectory(sub, () => {
    expect(listSites().map((s) => s.site)).toEqual(["localapp"]);
    expect(listPlaybooks().map((p) => p.id)).toEqual(["localapp/find"]);
  });

  // Bug #4: resolvePlaybookUrl & file:// matching
  const resolved = resolvePlaybookUrl("fixtures/app.html?mode=1#sec", project, { mustExist: true });
  expect(resolved).toBe(`${pathToFileURL(localHtml).href}?mode=1#sec`);
  expect(() => resolvePlaybookUrl("fixtures/missing.html", project, { mustExist: true })).toThrow(PlaybookError);

  const fileUrl = `${pathToFileURL(localHtml).href}?other=99`;
  // Bug #2: with empty providedParams {}, parameterized playbook is NOT auto-matched, but site facts ARE returned
  const noParamsMatch = matchPlaybooks(fileUrl, "Find Towel", project, {});
  expect(noParamsMatch.matched).toBeNull();
  expect(noParamsMatch.matchedSite?.site).toBe("localapp");
  expect(noParamsMatch.domainFacts).toEqual(["Local date is DD/MM/YYYY", "Click Find after typing"]);
  // Bug #1: allowedDomains stays empty when allowed_domains was not explicitly specified
  expect(noParamsMatch.allowedDomains).toEqual([]);

  // With { item: "Towel" } provided, playbook IS auto-matched
  const findPb = loadPlaybook("localapp/find", project);
  expect(findPb).not.toBeNull();
  if (!findPb) throw new Error("missing localapp/find");
  expect(requiredParams(findPb)).toEqual(["item"]);
  const withParamsMatch = matchPlaybooks(fileUrl, "Find Towel", project, { item: "Towel" });
  expect(withParamsMatch.matched?.id).toBe("localapp/find");
});

test("distillFromHistory strips URL query secrets, keeps latest attempt, and skips no-op clicks", () => {
  const draft = distillFromHistory({
    id: "crm/create",
    title: "Create customer",
    startUrl: "https://crm.test/new?token=secret123&user=alice",
    history: [
      { attempt: 1, kind: "click", action: "Wrong Button", page_changed: true },
      { attempt: 2, kind: "click", action: "Dead Button", page_changed: false },
      { attempt: 2, kind: "fill", action: "Customer Name", text: "Alice Secret" },
      { attempt: 2, kind: "human", action: "Enter OTP" },
      { attempt: 2, kind: "select", action: "Tier" },
      { attempt: 2, kind: "upload", action: "Avatar" },
      { attempt: 2, kind: "press", action: "Enter" },
      { attempt: 2, kind: "hover", action: "Menu" },
      { attempt: 2, kind: "click", action: "Submit", page_changed: true },
      { attempt: 2, kind: "tab", action: "TAB_2" },
    ],
  });
  expect(draft.status).toBe("draft");
  expect(draft.start_url).toBe("https://crm.test/new");
  expect(JSON.stringify(draft)).not.toContain("secret123");
  expect(draft.domains).toEqual(["crm.test"]);
  expect(draft.allowed_domains).toEqual([]);
  expect(draft.params).toHaveProperty("customer_name");
  expect(draft.steps.join("\n")).not.toContain("Alice Secret");
  expect(draft.steps.join("\n")).not.toContain("secret123");
  expect(draft.steps.join("\n")).not.toContain("Wrong Button");
  expect(draft.steps.join("\n")).not.toContain("Dead Button");
  expect(draft.steps[0]).toContain("{customer_name}");
  expect(draft.steps).toContain("[person] Enter OTP");
  expect(draft.steps).toContain('Upload file for "Avatar"');
});

test("distillFromHistory keeps a repeated press the page showed nothing for", () => {
  const press = (action: string, page_changed: boolean) => ({ kind: "click", action, page_changed });
  const draft = distillFromHistory({
    id: "events/rsvp",
    startUrl: "https://events.test/",
    history: [
      press("Dead Button", false),
      press("Add guest", true),
      press("Add guest", false),
      press("Add guest", true),
      press("Confirm", true),
    ],
  });
  expect(draft.steps).toEqual(['Click "Add guest"', 'Click "Add guest"', 'Click "Add guest"', 'Click "Confirm"']);
});

test("distillFromLog parses both recording logs and run logs safely", () => {
  const dir = tmpPath();
  mkdirSync(dir, { recursive: true });

  const recordLog = join(dir, "record.jsonl");
  writeFileSync(
    recordLog,
    [
      JSON.stringify({ type: "record_start", url: "https://app.test/login?code=secret" }),
      JSON.stringify({ type: "tab", change: "switched", title: "Initial" }),
      JSON.stringify({
        type: "action",
        operation: "fill",
        label: "Email",
        value: "alice@example.com",
        region: "main/form",
        url: "https://app.test/login?code=secret",
      }),
      JSON.stringify({
        type: "action",
        operation: "fill",
        label: "Email",
        value: "alice@example.com",
        region: "main/form",
      }),
      JSON.stringify({
        type: "action",
        operation: "fill",
        label: "Password",
        value: "<redacted>",
        region: "main/form:<redacted>",
      }),
      JSON.stringify({ type: "action", operation: "toggle", label: "Remember", checked: true, region: "main/form" }),
      JSON.stringify({
        type: "action",
        operation: "click",
        role: "none",
        label: "Sign in Email Password Remember Role Admin User Sign in whole page text",
        region: "main",
      }),
      JSON.stringify({
        type: "action",
        operation: "press_enter",
        role: "none",
        label: "Sign in Email Password whole page text",
        region: "main",
      }),
      JSON.stringify({
        type: "action",
        operation: "select",
        role: "combobox",
        label: "Role",
        value: "Admin",
        region: "main/form",
      }),
      JSON.stringify({ type: "action", operation: "click", label: "Sign in", region: "main/form" }),
      JSON.stringify({ type: "action", operation: "submit", label: "login" }),
      JSON.stringify({ type: "tab", change: "opened" }),
      JSON.stringify({ type: "unsupported", reason: "file_input", label: "Attachment" }),
      JSON.stringify({ type: "record_end", counts: { action: 7, tab: 2, unsupported: 1 } }),
    ].join("\n"),
  );

  const recRes = distillFromLog({ id: "app/login", logPath: recordLog });
  expect(recRes.summary.source).toBe("record");
  expect(recRes.summary.redacted_count).toBe(1);
  expect(recRes.summary.unsupported_count).toBe(1);
  expect(recRes.summary.regions_used).toEqual(["main/form", "main"]);
  expect(recRes.spec.start_url).toBe("https://app.test/login");
  expect(recRes.spec.steps.filter((s) => s.includes('Fill "Email"'))).toHaveLength(1);
  expect(recRes.spec.steps.join("\n")).not.toContain("alice@example.com");
  expect(recRes.spec.steps).toContain("[person] Enter Password");
  expect(recRes.spec.steps).toContain('Set "Remember" to checked');
  expect(recRes.spec.steps).toContain('Select "Role → Admin"');
  expect(recRes.spec.steps.join("\n")).not.toContain("whole page text");
  expect(recRes.spec.steps).toContain("Switch to the newly opened tab");
  expect(recRes.spec.steps).toContain("[person] Handle unsupported file_input (Attachment)");
  expect(recRes.summary.warnings.length).toBeGreaterThanOrEqual(2);

  const runLog = join(dir, "run.jsonl");
  writeFileSync(
    runLog,
    [
      JSON.stringify({ type: "run_start", goal: "Search city", url: "https://app.test/search?q=x", mode: "normal" }),
      JSON.stringify({ type: "page", url: "https://app.test/search?q=x" }),
      JSON.stringify({
        type: "step",
        step: 1,
        attempt: 1,
        kind: "fill",
        operation: "TYPE_TEXT",
        action: "City",
        value: "city",
        region: "main/form",
        url: "https://app.test/search",
      }),
      JSON.stringify({ type: "step_result", step: 1, page_changed: true }),
      JSON.stringify({ type: "step", step: 2, attempt: 1, kind: "click", operation: "CLICK", action: "Go" }),
      JSON.stringify({ type: "step_result", step: 2, page_changed: false }),
      JSON.stringify({ type: "escalation", reason: "Needs confirmation" }),
      JSON.stringify({ type: "run_end", status: "blocked", verified: false, reason: "Stopped" }),
    ].join("\n"),
  );

  const runRes = distillFromLog({ id: "app/search", logPath: runLog });
  expect(runRes.summary.source).toBe("run");
  expect(runRes.summary.run_status).toBe("blocked");
  expect(runRes.summary.verified).toBe(false);
  expect(runRes.spec.title).toBe("Search city");
  expect(runRes.spec.steps).toEqual(['Fill "City" with {city}']);
  expect(runRes.summary.warnings.some((w) => w.includes("escalation:"))).toBe(true);
  expect(runRes.summary.warnings.some((w) => w.includes("verified=false"))).toBe(true);

  expect(() => distillFromLog({ id: "app/none", logPath: join(dir, "missing.jsonl") })).toThrow(PlaybookError);
  const emptyLog = join(dir, "empty.jsonl");
  writeFileSync(emptyLog, "not-json\n");
  expect(() => distillFromLog({ id: "app/empty", logPath: emptyLog })).toThrow(PlaybookError);
});

test("fillParams, validatePlaybookId, check records, and CSV/JSON batch loading", () => {
  expect(fillParams("Book {nights} nights", { nights: "2" })).toBe("Book 2 nights");
  expect(() => fillParams("Book {missing}", {})).toThrow("Missing required playbook parameter");
  expect(() => validatePlaybookId("../escape")).toThrow("Invalid playbook id");

  const checked = { id: "shop/search", scope: "user" as const, digest: "abc123" };
  saveCheckRecord(
    { id: "shop/search", digest: "abc123", timestamp: "2026-12-14T00:00:00Z", results: { "text:OK": "PASS" } },
    checked,
  );
  expect(loadCheckRecord(checked)?.results["text:OK"]).toBe("PASS");
});

test("scope user refuses local pages (file, path, local address), scope project takes them", () => {
  const cwd = tmpPath();
  mkdirSync(cwd, { recursive: true });
  const playbook = (start_url: string) => ({
    id: "local/open",
    title: "Open",
    status: "draft" as const,
    domains: [],
    start_url,
    mode: "normal" as const,
    facts: [],
    params: {},
    steps: [],
  });
  const site = (base_url: string, pageUrl: string) => ({
    site: "local",
    title: "Local",
    description: "",
    status: "draft" as const,
    base_url,
    domains: [],
    pages: [{ url: pageUrl, purpose: "Page" }],
    facts: [],
  });

  for (const url of [
    "file:///tmp/a.html",
    "pages/a.html",
    "/tmp/a.html",
    "C:\\pages\\a.html",
    "http://localhost:3000/",
    "http://127.0.0.1/",
    "https://192.168.0.10/x",
    "http://[::1]:8080/",
    "http://app.localhost:{port}/",
  ]) {
    expect(() => savePlaybook(playbook(url), "user", cwd)).toThrow('scope "user"');
    expect(() => saveSite(site(url, "https://shop.test/"), "user", cwd)).toThrow('scope "user"');
    expect(() => saveSite(site("https://shop.test/", url), "user", cwd)).toThrow('scope "user"');
    expect(savePlaybook(playbook(url), "project", cwd).start_url).toBe(url);
  }
  expect(() => savePlaybook({ ...playbook(""), domains: ["localhost:3000"] }, "user", cwd)).toThrow('scope "user"');
  for (const url of ["", "{url}", "https://shop.test/", "http://shop.test:8080/"]) {
    expect(savePlaybook(playbook(url), "user", cwd).scope).toBe("user");
  }
});

test("a project playbook keeps its check history in the project, taking over an earlier user record once", async () => {
  const [alpha, beta] = [tmpPath(), tmpPath()];
  for (const dir of [alpha, beta]) mkdirSync(join(dir, ".wiz-browser"), { recursive: true });
  const record = (digest: string) => ({ id: "smoke", digest, timestamp: "t", results: { "text:OK": "PASS" as const } });
  const pb = { id: "smoke", scope: "project" as const, digest: "same" };
  saveCheckRecord(record("same"), { ...pb, scope: "user" });

  await inDirectory(alpha, () => {
    expect(loadCheckRecord(pb)?.digest).toBe("same");
    expect(loadCheckRecord({ ...pb, digest: "other" })).toBeNull();
    saveCheckRecord(record("alpha"), pb);
    expect(loadCheckRecord(pb)?.digest).toBe("alpha");
    expect(readFileSync(join(alpha, ".wiz-browser", "playbooks-state", ".gitignore"), "utf8")).toBe("*\n");
  });
  await inDirectory(beta, () => expect(loadCheckRecord(pb)?.digest).toBe("same"));
});

test("the tray_delete_one reference playbook names its row and parses", () => {
  const root = join(process.cwd(), "research", "playbooks");
  const parsed = parsePlaybookFile(join(root, "glasshouse-trays", "tray_delete_one.toml"), root, "user", root);
  expect(parsed?.id).toBe("glasshouse-trays/tray_delete_one");
  const step = parsed?.step_specs[0];
  expect(step?.within).toBe("Moonwort tray");
  expect(step?.what).toContain("Moonwort tray");
});
