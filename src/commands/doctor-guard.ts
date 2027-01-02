/**
 * The `allowed_domains` check of `wiz-browser doctor --browser NAME`: a definition only says its browser can refuse
 * requests, so this has it try, against a server on this machine. 127.0.0.1 is allowed and localhost is not.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Driver } from "../browser/driver.ts";

const OPENER = "wiz-browser open outside";
/** How long a request the browser was not stopped from sending may take to arrive. */
const ARRIVAL_MS = 1500;

export interface GuardResult {
  status: "OK" | "WARN" | "FAIL";
  detail: string;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, ARRIVAL_MS));

export async function checkDomainGuard(driver: Driver): Promise<GuardResult> {
  const received = new Set<string>();
  let port = 0;
  const outside = (path: string) => `http://localhost:${port}/${path}`;
  const inside = (path: string) => `http://127.0.0.1:${port}/${path}`;
  const server = createServer((request, response) => {
    const path = (request.url ?? "").slice(1);
    received.add(path);
    if (path === "redirect") return void response.writeHead(302, { location: outside("redirected") }).end();
    response.writeHead(200, { "content-type": "text/html" }).end("<p>wiz-browser</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  // A refused navigation throws: what counts is whether the server received the request.
  const visit = async (url: string) => {
    await driver.goto(url).catch(() => {});
    await pause();
  };
  try {
    // Without this, a browser that cannot reach this machine (a container) would seem to block everything.
    await visit(outside("control"));
    await visit(inside("allowed"));
    if (!received.has("control") || !received.has("allowed")) {
      return { status: "WARN", detail: "not verified: the browser cannot reach a test server on this machine" };
    }
    await driver.guardDocuments(["127.0.0.1"]);
    await visit(inside("redirect"));
    await visit(inside("opener"));
    await driver.evaluate(
      `document.body.innerHTML = '<button onclick="window.open(\\'${outside("popup")}\\')">${OPENER}</button>'`,
    );
    const page = await driver.observe();
    const action = page.actions.find((candidate: { label?: string }) => candidate.label === OPENER);
    if (!action) return { status: "WARN", detail: "not verified: the test page could not be operated" };
    await driver.act(action, page, null, driver.mintPressToken?.()).catch(() => {});
    await pause();
    const passed = [
      ...(received.has("redirected") ? ["a redirect"] : []),
      ...(received.has("popup") ? ["window.open"] : []),
    ];
    return passed.length
      ? {
          status: "FAIL",
          detail: `a request outside the hosts was sent through ${passed.join(" and ")}: remove allowed_domains`,
        }
      : { status: "OK", detail: "refused a redirect and window.open outside the allowed host" };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
