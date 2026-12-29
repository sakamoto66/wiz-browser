import { readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { CycleMemory } from "../src/agent/cycles.ts";
import { otherItem, unrequestedChange } from "../src/agent/goal-intent.ts";
import type { Page } from "../src/core/types.ts";

const page = (text: string, url = "https://x.test/list?v=1") => ({ url, title: "t", text, actions: [] }) as Page;
const click = { kind: "click", role: "button" };

test("a press that led around the same circle twice is not chosen again", () => {
  const cycles = new CycleMemory();
  const lap = () => {
    cycles.observe(page("ascending"));
    cycles.pressed("click:Descending", click);
    cycles.observe(page("descending"));
    cycles.pressed("click:Ascending", click);
  };
  lap();
  cycles.observe(page("ascending"));
  expect(cycles.vetoed.size).toBe(0);
  lap();
  cycles.observe(page("ascending"));
  expect([...cycles.vetoed]).toEqual(["click:Descending"]);
});

test("a link that reloads its page is vetoed, a button pressed several times is not", () => {
  const cycles = new CycleMemory();
  cycles.observe(page("reports"));
  cycles.pressed("click:Add guest", click);
  cycles.observe(page("reports"));
  expect(cycles.vetoed.size).toBe(0);
  cycles.pressed("click:Reports", { kind: "click", role: "link" });
  cycles.observe(page("reports", "https://x.test/list?v=2"));
  expect([...cycles.vetoed]).toEqual(["click:Reports"]);
});

test("a change to the account or cart needs the goal to ask for it", () => {
  const sorted = "Show PS4 accessories sorted by ascending price";
  expect(unrequestedChange("Add to Wish List", sorted)).toBe(true);
  expect(unrequestedChange("Add to Compare", sorted)).toBe(true);
  expect(unrequestedChange("Add to Cart", sorted)).toBe(true);
  expect(unrequestedChange("Add to Wish List", "Add the lamp to my wish list")).toBe(false);
  expect(unrequestedChange("Add to Cart", "Add one towel to the cart")).toBe(false);
  expect(unrequestedChange("Subscribe", "Subscribe to the newsletter")).toBe(false);
  expect(unrequestedChange("Remove This Item", sorted)).toBe(false);
});

test("no press of a task's reference script counts as unrequested", async () => {
  for (const file of readdirSync("tasks").filter((name) => name.endsWith(".ts"))) {
    const { GOAL, SCRIPT } = (await import(`../tasks/${file}`)) as { GOAL: string; SCRIPT: { label?: string }[] };
    for (const { label } of SCRIPT) expect(unrequestedChange(label ?? "", GOAL), `${file} ${label}`).toBe(false);
  }
});

test("another number of the item the goal names is not pressed", () => {
  const goal = "Add one Sage Cushion 420 to the cart.";
  expect(otherItem("Add Sage Cushion 92 to cart", goal)).toBe(true);
  expect(otherItem("Add Sage Cushion 4200 to cart", goal)).toBe(true);
  expect(otherItem("Add Sage Cushion 420 to cart", goal)).toBe(false);
  expect(otherItem("Page 2", goal)).toBe(false);
  expect(otherItem("Add Moss Towel 3 to cart", goal)).toBe(false);
});
