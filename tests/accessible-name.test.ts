import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { ROOT } from "./helpers.ts";

const NODE_TEXT = 3;
const NODE_ELEMENT = 1;

interface FakeNode {
  nodeType: number;
  textContent?: string;
}

interface FakeRoot {
  getElementById: (id: string) => FakeElement | null;
}

interface FakeElement extends FakeNode {
  tagName: string;
  childNodes: FakeNode[];
  parentElement: FakeElement | null;
  type?: string;
  value?: string;
  labels?: FakeElement[];
  getAttribute: (name: string) => string | null;
  getRootNode: () => FakeRoot;
  checkVisibility: () => boolean;
  querySelectorAll: (selector: string) => FakeElement[];
  closest: (selector: string) => FakeElement | null;
}

function loadAccessibleName(): (element: FakeElement | null) => string {
  const constantsSrc = readFileSync(join(ROOT, "assets/snapshot/constants.js"), "utf8");
  const elementsSrc = readFileSync(join(ROOT, "assets/snapshot/elements.js"), "utf8");
  const context = {
    Node: { TEXT_NODE: NODE_TEXT, ELEMENT_NODE: NODE_ELEMENT },
    Set,
    String,
    Number,
    Boolean,
    Object,
    Array,
    Math,
  };
  const makeConstants = runInNewContext(constantsSrc, context) as () => Record<string, unknown>;
  const makeElements = runInNewContext(elementsSrc, context) as (
    constants: Record<string, unknown>,
    dom: {
      closestDeep: (el: FakeElement, sel: string) => FakeElement | null;
      flatParent: (el: FakeElement) => FakeElement | null;
      flatChildren: (element: FakeElement) => FakeNode[];
    },
  ) => { accessibleName: (element: FakeElement | null) => string };

  const constants = makeConstants();
  const { accessibleName } = makeElements(constants, {
    closestDeep: (el, sel) => el.closest(sel),
    flatParent: (el) => el.parentElement,
    flatChildren: (element) => element.childNodes,
  });
  return accessibleName;
}

function text(content: string): FakeNode {
  return { nodeType: NODE_TEXT, textContent: content };
}

function matchesTagSelector(el: FakeElement, selector: string): boolean {
  const parts = selector.split(",").map((s) => s.trim().toLowerCase());
  return parts.some((part) => {
    if (part === '[aria-hidden="true"]') return el.getAttribute("aria-hidden") === "true";
    if (part === "[inert]") return el.getAttribute("inert") !== null;
    return /^[a-z]+$/.test(part) && el.tagName.toLowerCase() === part;
  });
}

function createTree(ids: Record<string, FakeElement> = {}) {
  const root: FakeRoot = {
    getElementById: (id) => ids[id] ?? null,
  };

  function el(
    tagName: string,
    attrs: Record<string, string> = {},
    children: Array<FakeNode | string> = [],
    props: { type?: string; value?: string; labels?: FakeElement[]; hidden?: boolean } = {},
  ): FakeElement {
    const childNodes = children.map((child) => (typeof child === "string" ? text(child) : child));
    const element: FakeElement = {
      nodeType: NODE_ELEMENT,
      tagName: tagName.toUpperCase(),
      childNodes,
      parentElement: null,
      type: props.type,
      value: props.value,
      labels: props.labels,
      getAttribute: (name) => (name in attrs ? attrs[name] : null),
      getRootNode: () => root,
      checkVisibility: () => !props.hidden,
      querySelectorAll(selector: string) {
        const out: FakeElement[] = [];
        const walk = (node: FakeElement) => {
          for (const child of node.childNodes) {
            if (child.nodeType !== NODE_ELEMENT) continue;
            const childEl = child as FakeElement;
            if (matchesTagSelector(childEl, selector)) out.push(childEl);
            walk(childEl);
          }
        };
        walk(element);
        return out;
      },
      closest(selector: string) {
        for (let cur: FakeElement | null = element; cur; cur = cur.parentElement) {
          if (matchesTagSelector(cur, selector)) return cur;
        }
        return null;
      },
    };
    for (const child of childNodes) {
      if (child.nodeType === NODE_ELEMENT) (child as FakeElement).parentElement = element;
    }
    if (attrs.id) {
      ids[attrs.id] = element;
    }
    return element;
  }

  return { el };
}

const accessibleName = loadAccessibleName();

describe("accessibleName", () => {
  test("returns empty string directly for SCRIPT, STYLE, NOSCRIPT, and TEMPLATE", () => {
    const { el } = createTree();
    for (const tag of ["script", "style", "noscript", "template"]) {
      const node = el(tag, {}, ["console.log('secret');"]);
      expect(accessibleName(node)).toBe("");
    }
  });

  test("excludes direct SCRIPT, STYLE, NOSCRIPT, and TEMPLATE children from labels", () => {
    const { el } = createTree();
    const tab = el("a", { role: "tab", href: "#history" }, [
      el("span", {}, ["Comments History"]),
      el("script", {}, ["window.initTab('secret_inline_js');"]),
      el("style", {}, [".tab { color: red; }"]),
      el("noscript", {}, ["Enable JavaScript"]),
      el("template", {}, [el("span", {}, ["Template Payload"])]),
    ]);
    expect(accessibleName(tab)).toBe("Comments History");
  });

  test("excludes nested non-content tags inside child containers while keeping sibling text", () => {
    const { el } = createTree();
    const button = el("button", { type: "button" }, [
      el("div", {}, [
        el("span", {}, ["Save"]),
        el("script", {}, ["alert('nested_script')"]),
        el("style", {}, [".btn { display: block; }"]),
        el("noscript", {}, ["No JS fallback"]),
        el("template", {}, ["Hidden template"]),
        el("span", {}, ["Order"]),
      ]),
    ]);
    expect(accessibleName(button)).toBe("Save Order");
  });

  test("excludes non-content tags between text nodes without extra whitespace", () => {
    const { el } = createTree();
    const button = el("button", { type: "button" }, [
      "Add",
      el("script", {}, ["doSomething()"]),
      el("style", {}, ["body {}"]),
      "to Cart",
    ]);
    expect(accessibleName(button)).toBe("Add to Cart");
  });

  test("excludes non-content tags referenced directly or indirectly by aria-labelledby", () => {
    const { el } = createTree();
    el("script", { id: "bad-script" }, ["secretScript()"]);
    el("style", { id: "bad-style" }, [".hidden { color: blue; }"]);
    el("noscript", { id: "bad-noscript" }, ["noscript text"]);
    el("template", { id: "bad-template" }, ["template text"]);
    el("span", { id: "good-label" }, ["Customer", el("script", {}, ["ignored()"]), "Notes"]);

    const withMixedRefs = el("button", {
      "aria-labelledby": "bad-script bad-style good-label bad-noscript bad-template",
    });
    expect(accessibleName(withMixedRefs)).toBe("Customer Notes");

    const onlyBadRef = el("button", {
      "aria-labelledby": "bad-script bad-style",
      title: "Fallback Title",
    });
    expect(accessibleName(onlyBadRef)).toBe("Fallback Title");
  });

  test("preserves existing label computation for text, aria-label, alt, title, placeholder, submit value, and aria-hidden", () => {
    const { el } = createTree();
    expect(accessibleName(el("button", { "aria-label": "Close dialog" }, ["X", el("script", {}, ["x()"])]))).toBe(
      "Close dialog",
    );
    expect(accessibleName(el("img", { alt: "Product photo" }))).toBe("Product photo");
    expect(accessibleName(el("input", { title: "Search query", placeholder: "Type here" }))).toBe("Search query");
    expect(accessibleName(el("input", { placeholder: "Order notes" }))).toBe("Order notes");
    expect(accessibleName(el("input", {}, [], { type: "submit", value: "Submit Order" }))).toBe("Submit Order");
    // `<button type="submit" value="1">` uses child content or `title`, never its form submission `value`.
    expect(
      accessibleName(
        el("button", { title: "Upvote" }, [el("span", { "aria-hidden": "true" }, ["up"])], {
          type: "submit",
          value: "1",
        }),
      ),
    ).toBe("Upvote");
    expect(accessibleName(el("button", {}, ["Save"], { type: "submit", value: "1" }))).toBe("Save");
    expect(
      accessibleName(el("button", {}, [el("span", { "aria-hidden": "true" }, ["Icon"]), el("span", {}, ["Delete"])])),
    ).toBe("Delete");
    // CSS-hidden descendants (e.g. Magento Admin tab error/changed spans) are excluded from accessibleName,
    // while aria-labelledby referencing a hidden element still resolves per W3C AccName.
    expect(
      accessibleName(
        el("a", { href: "#info" }, [
          el("span", {}, ["Information"]),
          el("span", { class: "_error" }, ["This tab contains invalid data."], { hidden: true }),
        ]),
      ),
    ).toBe("Information");
    const { el: el2 } = createTree();
    el2("span", { id: "hidden-lbl" }, ["Hidden Label"], { hidden: true });
    expect(accessibleName(el2("input", { "aria-labelledby": "hidden-lbl" }))).toBe("Hidden Label");
  });

  test("disambiguates unnamed sibling inputs under a shared field label or fieldset legend", () => {
    const { el } = createTree();
    const streetLabel = el("label", { for: "street0" }, ["Street Address"]);
    const street0 = el("input", { id: "street0", name: "street[0]" }, [], { type: "text", labels: [streetLabel] });
    const street1 = el("input", { id: "street1", name: "street[1]" }, [], { type: "text" });
    const street2 = el("input", { id: "street2", name: "street[2]" }, [], { type: "text" });
    el("div", { class: "admin__field" }, [
      streetLabel,
      el("div", { class: "control" }, [street0, el("div", { class: "nested" }, [street1, street2])]),
    ]);
    expect(accessibleName(street0)).toBe("Street Address");
    expect(accessibleName(street1)).toBe("Street Address (2)");
    expect(accessibleName(street2)).toBe("Street Address (3)");

    // Fieldset legend covering multiple unnamed inputs.
    const fromInput = el("input", {}, [], { type: "text" });
    const toInput = el("input", {}, [], { type: "text" });
    el("fieldset", {}, [el("legend", {}, ["Date Range"]), el("div", {}, [fromInput, toInput])]);
    expect(accessibleName(fromInput)).toBe("Date Range (1)");
    expect(accessibleName(toInput)).toBe("Date Range (2)");

    // Single unnamed input next to an unassociated <label> inherits the label directly without "(1)".
    const phoneInput = el("input", {}, [], { type: "tel" });
    el("div", { class: "field" }, [el("label", {}, ["Phone"]), phoneInput]);
    expect(accessibleName(phoneInput)).toBe("Phone");

    // Sibling button-type inputs (submit/button/reset/image) must not inflate control count or steal the group label.
    const searchInput = el("input", {}, [], { type: "text" });
    const searchSubmit = el("input", {}, [], { type: "submit", value: "Go" });
    const searchImage = el("input", {}, [], { type: "image" });
    el("div", { class: "field" }, [el("label", {}, ["Search"]), searchInput, searchSubmit, searchImage]);
    expect(accessibleName(searchInput)).toBe("Search");
    expect(accessibleName(searchSubmit)).toBe("Go");
    expect(accessibleName(searchImage)).toBe("");

    // Multi-label sibling container must NOT steal a neighbor's label.
    const unnamedInMultiLabel = el("input", {}, [], { type: "text" });
    el("div", { class: "row" }, [el("label", {}, ["First Name"]), el("label", {}, ["Last Name"]), unnamedInMultiLabel]);
    expect(accessibleName(unnamedInMultiLabel)).toBe("");

    // Autocomplete fallback when no label/group exists (ignoring on/off).
    expect(accessibleName(el("input", { autocomplete: "shipping address-line2" }, [], { type: "text" }))).toBe(
      "address line 2",
    );
    expect(accessibleName(el("input", { autocomplete: "off" }, [], { type: "text" }))).toBe("");
  });
});
