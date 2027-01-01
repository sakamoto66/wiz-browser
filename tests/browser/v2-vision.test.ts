/** Real headless Chrome E2E tests for hybrid DOM + Jev Vision (`box`, `noul`, `click_box`, `fill_box`). */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { deps, OK } from "../../src/commands/context.ts";
import type { PerceptionRequest } from "../../src/core/types.ts";
import { executeRead } from "../../src/service/read.ts";
import { executeVerify } from "../../src/service/verify.ts";
import { SiteMemory } from "../../src/storage/memory.ts";
import { call, command } from "../helpers.ts";
import { isolate } from "../jev.ts";

const CANVAS_HTML = `<!doctype html>
<html>
<head><title>Canvas Seats</title></head>
<body style="margin:0;padding:0">
  <canvas id="map" width="400" height="200" style="display:block;border:1px solid #333"></canvas>
  <input id="note" type="text" style="position:absolute;left:20px;top:220px;width:200px;height:30px">
  <p id="picked" style="position:absolute;left:20px;top:270px">None</p>
  <script>
    const c = document.getElementById('map');
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(100, 50, 100, 60);
    c.addEventListener('click', (e) => {
      const r = c.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      if (x >= 100 && x <= 200 && y >= 50 && y <= 110) {
        document.getElementById('picked').textContent = 'Seat B4 Picked';
      }
    });
  </script>
</body>
</html>`;

let server: Server;
let baseUrl: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(CANVAS_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  ({ cleanup } = isolate());
});

afterEach(async () => {
  await cleanup();
});

test("VisionFallback clicks an unseen Canvas seat via click_box and visual read/verify work on real Chrome", async () => {
  let receivedJpeg = "";
  deps.policy = () =>
    ({
      name: "vision-stub",
      calls: [],
      config: () => ({ chooser: "jev-1.14.0-stub" }),
      scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
        new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
      perceive: async (req: PerceptionRequest) => {
        const picked = String(req.page.text ?? "").includes("Seat B4 Picked");
        return {
          goalDone: picked ? 0.95 : 0,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.95,
        };
      },
      locateBox: async (jpeg: string, instruction: string) => {
        receivedJpeg = jpeg;
        if (instruction.includes("note box")) {
          // Input at (20..220, 220..250) on 1280x720 viewport -> center ~(120, 235)
          return {
            visible: 0.95,
            box: { left: 20 / 1280, right: 220 / 1280, top: 220 / 720, bottom: 250 / 720 },
            confidence: 0.92,
          };
        }
        // Green rect at (100..200, 50..110) on 1280x720 viewport -> center (150, 80)
        return {
          visible: 0.96,
          box: { left: 100 / 1280, right: 200 / 1280, top: 50 / 720, bottom: 110 / 720 },
          confidence: 0.91,
        };
      },
      askVisual: async (jpeg: string) => {
        receivedJpeg = jpeg;
        return { noul: 0.93, confidence: 0.93 };
      },
      verifyVisualClaims: async (_jpeg: string, claims: string[]) =>
        new Map(claims.map((c) => [c, { verdict: "MET" as const, confidence: 0.94 }])),
    }) as never;

  // 1. `do` triggers VisionFallback on unseen Canvas and clicks Canvas seat B4!
  const ran = await command(
    "do",
    "--check",
    "text:Seat B4 Picked",
    "--url",
    baseUrl,
    "--goal",
    "Pick green seat B4 on the canvas",
  );
  expect(ran.code).toBe(OK);
  const res = JSON.parse(ran.out);
  expect(res.status).toBe("done");
  expect(res.text).toContain("Seat B4 Picked");
  // Real JPEG base64 header starts with /9j/
  expect(receivedJpeg.startsWith("/9j/")).toBe(true);
  expect(new SiteMemory().landmarks(baseUrl).length).toBeGreaterThanOrEqual(1);

  // 2. `read visual --question` answers visual Q&A without sending image to host
  const visRead = JSON.parse((await call(executeRead, { mode: "visual", question: "Is the green seat visible?" })).out);
  expect(visRead.visual.answer).toBe(true);
  expect(visRead.visual.confidence).toBe(0.93);

  // 3. `verify` mixes deterministic DOM check and Jev Vision `visual:` check
  const ver = await call(executeVerify, { expect: ["text:Seat B4 Picked", "visual:Green seat rectangle is visible"] });
  expect(ver.code).toBe(OK);
  const verJson = JSON.parse(ver.out);
  expect(verJson.overall).toBe("ACCEPT");
  expect(verJson.items).toHaveLength(2);

  await command("session", "close", "--status", "done");
});
