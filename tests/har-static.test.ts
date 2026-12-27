import { describe, expect, test } from "vitest";
import { isStaticAssetUrl } from "../research/webarena/har-trim.ts";
import { startHar, WITHOUT_STATIC_URL } from "../src/browser/har.ts";

describe("WITHOUT_STATIC_URL", () => {
  // The recording filter and the trim of a finished file have to agree on what a static file is.
  test.each([
    "http://shop.test/",
    "http://shop.test/app.js",
    "http://shop.test/static/frontend/a.min.css?v=2",
    "https://shop.test/media/p/x.JPG",
    "https://shop.test/media/p/x.jpg#top",
    "http://shop.test:7770/fonts/a.woff2",
    "http://shop.test/a.js/b",
    "http://shop.test/a.json",
    "http://shop.test/a;v=1.js",
    "http://shop.test/search?file=a.js",
    "http://example.js/",
    "http://shop.test/page/section/load/?sections=cart",
    "ws://shop.test/socket",
  ])("%s", (url) => {
    expect(WITHOUT_STATIC_URL.test(url)).toBe(!isStaticAssetUrl(url));
  });

  test("leaves out what is not on the network, and applies only when asked", async () => {
    expect(WITHOUT_STATIC_URL.test("chrome-extension://abc/x.html")).toBe(false);
    const asked: RegExp[] = [];
    const context = {
      tracing: { startHar: async (_path: string, options: { urlFilter: RegExp }) => asked.push(options.urlFilter) },
    } as unknown as Parameters<typeof startHar>[0];
    await startHar(context, "/tmp/a.har");
    await startHar(context, "/tmp/a.har", true);
    expect(asked[0]?.test("http://shop.test/app.js")).toBe(true);
    expect(asked[1]?.test("http://shop.test/app.js")).toBe(false);
  });
});
