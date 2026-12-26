import { expect, test } from "vitest";
import { hostAllowed } from "../src/core/hosts.ts";

test("a host matches itself and its subdomains, and a port in the rule must match", () => {
  const allow = ["shop.test", "localhost:8080"];
  expect(hostAllowed("https://shop.test/cart?x=1", allow)).toBe(true);
  expect(hostAllowed("https://api.shop.test/", allow)).toBe(true);
  expect(hostAllowed("https://evilshop.test/", allow)).toBe(false);
  expect(hostAllowed("https://shop.test.evil.com/", allow)).toBe(false);
  expect(hostAllowed("http://localhost:8080/", allow)).toBe(true);
  expect(hostAllowed("http://localhost:9090/", allow)).toBe(false);
  expect(hostAllowed("about:blank", allow)).toBe(true);
  expect(hostAllowed("file:///etc/passwd", allow)).toBe(false);
  expect(hostAllowed("not a url", allow)).toBe(false);
});

test("trailing FQDN dots and case differences are normalized", () => {
  expect(hostAllowed("https://example.com./account", ["example.com"])).toBe(true);
  expect(hostAllowed("https://sub.example.com./account", ["example.com."])).toBe(true);
  expect(hostAllowed("https://EXAMPLE.COM/account", ["EXAMPLE.COM"])).toBe(true);
  expect(hostAllowed("https://evilexample.com./account", ["example.com"])).toBe(false);
  expect(hostAllowed("https://example.com./account", [""])).toBe(false);
});
