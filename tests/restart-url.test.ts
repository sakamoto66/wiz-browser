import { expect, test } from "vitest";
import { targetUrlFor } from "../src/service/do-entry.ts";

const state = { start_url: "https://shop.test/", page: { url: "https://shop.test/cart" } } as never;

test("a restart opens the url given with it, else the start page", () => {
  expect(targetUrlFor({ restart: true, url: "https://shop.test/list" } as never, state)).toBe("https://shop.test/list");
  expect(targetUrlFor({ restart: true } as never, state)).toBe("https://shop.test/");
});
