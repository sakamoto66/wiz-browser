import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { ROOT } from "./helpers.ts";

interface FakeInput {
  tagName: string;
  type: string;
  name: string;
  id: string;
  value: string;
  isConnected: boolean;
  isContentEditable?: boolean;
  readOnly?: boolean;
  checked?: boolean;
  selectedIndex?: number;
  selectedOptions?: { value: string }[];
  form?: null;
  attrs: Record<string, string>;
  label: string;
  textSecurity?: string;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  matches: () => boolean;
  querySelectorAll: () => never[];
  getBoundingClientRect: () => { x: number; y: number; width: number; height: number };
  getRootNode: () => { host?: null };
  parentElement: null;
}

function makeInput(opts: {
  type?: string;
  name?: string;
  id?: string;
  value?: string;
  attrs?: Record<string, string>;
  label?: string;
  textSecurity?: string;
}): FakeInput {
  const attrs = opts.attrs ?? {};
  return {
    tagName: "INPUT",
    type: opts.type ?? "text",
    name: opts.name ?? "",
    id: opts.id ?? "",
    value: opts.value ?? "",
    isConnected: true,
    readOnly: false,
    attrs,
    label: opts.label ?? "",
    textSecurity: opts.textSecurity,
    getAttribute: (name) => attrs[name] ?? null,
    hasAttribute: (name) => name in attrs,
    matches: () => false,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 100, height: 24 }),
    getRootNode: () => ({}),
    parentElement: null,
  };
}

function loadSecretHarness(elements: FakeInput[]) {
  const constantsSrc = readFileSync(join(ROOT, "assets/snapshot/constants.js"), "utf8");
  const nodesSrc = readFileSync(join(ROOT, "assets/snapshot/nodes.js"), "utf8");
  const secretSrc = readFileSync(join(ROOT, "assets/snapshot/secret.js"), "utf8");
  const actionsSrc = readFileSync(join(ROOT, "assets/snapshot/actions.js"), "utf8");
  const freshnessSrc = readFileSync(join(ROOT, "assets/snapshot/freshness.js"), "utf8");

  const context = {
    window: {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    Element: class {},
    Set,
    WeakSet,
    WeakMap,
    Map,
    String,
    Number,
    Boolean,
    Object,
    Array,
    Math,
    RegExp,
    innerWidth: 1280,
    innerHeight: 720,
    scrollX: 0,
    scrollY: 0,
    performance: { timeOrigin: 1 },
    location: { href: "https://example.test/" },
    document: {},
    getComputedStyle: (el: FakeInput) => ({
      cursor: "auto",
      position: "static",
      webkitTextSecurity: el.textSecurity ?? "none",
      getPropertyValue: (name: string) => (name === "-webkit-text-security" ? (el.textSecurity ?? "none") : ""),
    }),
  };

  const dom = {
    walkDeep: () => elements,
    queryAllDeep: () => elements,
    closestDeep: () => null,
    flatParent: () => null,
    deepElementFromPoint: () => null,
  };

  const snapshot = () => {
    const C = (runInNewContext(constantsSrc, context) as () => Record<string, unknown>)();
    const nodes = (
      runInNewContext(nodesSrc, context) as () => {
        state: Record<string, unknown>;
        nodeId: (el: FakeInput) => number;
      }
    )();
    const makeSecret = runInNewContext(secretSrc, context) as (everPassword: WeakSet<object>) => {
      secretName: (text: string) => boolean;
      isSecret: (el: FakeInput, label: string) => boolean;
      maskValue: (value: string) => string;
    };
    const sec = makeSecret(nodes.state.everPassword as WeakSet<object>);
    const inputRoles = C.INPUT_ROLES as Record<string, string>;
    const unobservedTypes = C.UNOBSERVED_INPUT_TYPES as string[];
    const el = {
      isFileInput: () => false,
      isToggleInput: () => false,
      isToggleWithVisibleLabel: () => false,
      isCodeEditorInput: () => false,
      isObservableInput: (item: FakeInput) => !unobservedTypes.includes(item.type),
      isVisible: () => true,
      isDisabled: () => false,
      isEditable: () => true,
      targetRole: (item: FakeInput) => inputRoles[item.type] ?? null,
      accessibleName: (item: FakeInput) => item.label || item.name || "",
      squash: (text: string) => text,
      where: () => "in view",
    };
    const region = { key: "main", actions: 0, offscreen_actions: 0 };
    const reg = { regionOf: () => region, actionRegions: new Map() };

    const freshness = (
      runInNewContext(freshnessSrc, context) as (
        c: unknown,
        n: unknown,
        d: unknown,
        e: unknown,
        s: unknown,
      ) => { formFieldsKey: () => unknown[][] }
    )(C, nodes, dom, el, sec);
    const actions = (
      runInNewContext(actionsSrc, context) as (
        c: unknown,
        n: unknown,
        d: unknown,
        e: unknown,
        r: unknown,
        s: unknown,
      ) => { collectActions: () => Array<{ kind: string; label: string; value?: string }> }
    )(C, nodes, dom, el, reg, sec);

    return { sec, state: nodes.state, actions, freshness };
  };

  return { ...snapshot(), snapshot };
}

describe("snapshot secret masking", () => {
  test("masks cleartext values of secret-classified inputs in actions, formFieldsKey and guard", () => {
    const otp = makeInput({ attrs: { autocomplete: "one-time-code" }, label: "Code", value: "123456" });
    const card = makeInput({ attrs: { autocomplete: "cc-number" }, label: "Number", value: "4111-1111" });
    const apiKey = makeInput({ name: "api_key", label: "Key", value: "sk-live-secret" });
    const maskedCss = makeInput({ name: "code_box", label: "Box", value: "9999", textSecurity: "disc" });
    const emptySecret = makeInput({ name: "api_key", label: "Empty Key", value: "" });
    const normal = makeInput({ name: "city", label: "City", value: "Tokyo" });

    const { actions, freshness, state } = loadSecretHarness([otp, card, apiKey, maskedCss, emptySecret, normal]);
    const collected = actions.collectActions();

    const valuesByLabel = (label: string) => collected.filter((a) => a.label === label).map((a) => a.value);
    expect(valuesByLabel("Code")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Open Code")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Number")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Open Number")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Key")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Open Key")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Box")).toEqual(["<redacted>"]);
    expect(valuesByLabel("Empty Key")).toEqual([""]);
    expect(valuesByLabel("City")).toEqual(["Tokyo"]);
    expect(valuesByLabel("Open City")).toEqual(["Tokyo"]);

    const keys = freshness.formFieldsKey();
    expect(keys.map((row) => row[1])).toEqual(["<redacted>", "<redacted>", "<redacted>", "<redacted>", "", "Tokyo"]);

    const guardFn = state.guard as (el: FakeInput) => unknown[];
    expect(guardFn(otp)[3]).toBe("<redacted>");
    expect(guardFn(apiKey)[3]).toBe("<redacted>");
    expect(guardFn(emptySecret)[3]).toBe("");
    expect(guardFn(normal)[3]).toBe("Tokyo");
  });

  test("remembers password inputs observed during collectActions when later toggled to type=text", () => {
    const pw = makeInput({ type: "password", name: "field_a", label: "Enter", value: "" });
    const harness = loadSecretHarness([pw]);

    // Password inputs are omitted from actions, yet recorded in state.everPassword without manual seeding.
    expect(harness.actions.collectActions()).toEqual([]);

    pw.type = "text";
    pw.value = "s3cr3t";

    const next = harness.snapshot();
    expect(next.actions.collectActions().map((a) => a.value)).toEqual(["<redacted>", "<redacted>"]);
    expect(next.freshness.formFieldsKey().map((row) => row[1])).toEqual(["<redacted>"]);
    const guardFn = next.state.guard as (el: FakeInput) => unknown[];
    expect(guardFn(pw)[3]).toBe("<redacted>");
  });

  test("remembers password inputs observed during formFieldsKey when later toggled to type=text", () => {
    const pw = makeInput({ type: "password", name: "field_b", label: "Enter", value: "" });
    const harness = loadSecretHarness([pw]);

    // Password inputs are omitted from formFieldsKey, yet recorded in state.everPassword without manual seeding.
    expect(harness.freshness.formFieldsKey()).toEqual([]);

    pw.type = "text";
    pw.value = "s3cr3t";

    const next = harness.snapshot();
    expect(next.actions.collectActions().map((a) => a.value)).toEqual(["<redacted>", "<redacted>"]);
    expect(next.freshness.formFieldsKey().map((row) => row[1])).toEqual(["<redacted>"]);
    const guardFn = next.state.guard as (el: FakeInput) => unknown[];
    expect(guardFn(pw)[3]).toBe("<redacted>");
  });

  test("matches secret autocomplete tokens case-insensitively", () => {
    const upperCard = makeInput({ attrs: { autocomplete: "CC-NUMBER" }, label: "Number", value: "4111-1111" });
    const { actions, freshness, state } = loadSecretHarness([upperCard]);

    expect(actions.collectActions().map((a) => a.value)).toEqual(["<redacted>", "<redacted>"]);
    expect(freshness.formFieldsKey().map((row) => row[1])).toEqual(["<redacted>"]);
    const guardFn = state.guard as (el: FakeInput) => unknown[];
    expect(guardFn(upperCard)[3]).toBe("<redacted>");
  });
});
