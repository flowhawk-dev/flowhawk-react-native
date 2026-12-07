// The real Sentry JavaScript SDK (@sentry/browser, the version @sentry/react-native builds on) started by
// Flowhawk.init in Chromium, sending to a local stand-in for Flowhawk: errors, the page-load transaction and a session
// replay are checked on the wire, then written to packages/schema/sdk-envelopes/js/, which the server's tests ingest
// (apps/server/src/sentry/sdk-envelopes.test.ts). Needs Playwright's Chromium; no network.
//   npm run e2e -w @flowhawk/react-native
import { createRequire } from "node:module";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "../../schema/sdk-envelopes/js");
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");

const ENTRY = `
import * as Sentry from "@sentry/browser";
import { Flowhawk } from "../src/index";
Flowhawk.init(Sentry, {
  apiUrl: "http://flowhawk.test", key: "flowhawk_browser_test", project: "5", service: "shop-web", release: "shop-web@3.1.0", environment: "production",
  sentry: { integrations: [Sentry.browserTracingIntegration(), Sentry.replayIntegration({ maskAllText: true, blockAllMedia: true, minReplayDuration: 0 })], replaysSessionSampleRate: 1 },
});
window.checkout = async () => {
  Flowhawk.setFlow("checkout", "pay");
  document.querySelector("#total").textContent = "Total: 42.00";
  Sentry.captureException(new TypeError("Cannot read properties of undefined (reading 'card')"));
  await new Promise((r) => setTimeout(r, 500));
  await Sentry.getReplay()?.flush();
  await Sentry.flush(5000);
  return Flowhawk.sessionId();
};`;

const bundle = await build({ stdin: { contents: ENTRY, resolveDir: here, loader: "ts" }, bundle: true, write: false, format: "iife", platform: "browser", target: "es2020" });
const js = bundle.outputFiles[0]!.text;
const html = `<!doctype html><html><body><h1>Checkout</h1><p id="total">Total: 0</p><button id="pay">Pay</button><script>${js.replace(/<\/script/g, "<\\/script")}</script></body></html>`;

const envelopes: Buffer[] = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.host === "app.test") return route.fulfill({ contentType: "text/html", body: html });
    if (u.host === "flowhawk.test" && u.pathname === "/v1/mobile/config") {
      assert.equal(route.request().headers().authorization, "Bearer flowhawk_browser_test");
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ sampleRate: 1, screens: {}, flows: { checkout: 1 }, poll_interval_s: 60 }) });
    }
    if (u.host === "flowhawk.test" && u.pathname === "/api/5/envelope/") {
      envelopes.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
      return route.fulfill({ contentType: "application/json", body: "{}" });
    }
    return route.abort();
  });
  await page.goto("http://app.test/checkout");
  await page.click("#pay");
  const session = (await page.evaluate("window.checkout()")) as string;
  await page.waitForTimeout(1000);

  const text = envelopes.map((e) => e.toString("latin1"));
  const types = text.flatMap((t) => [...t.matchAll(/"type":"(\w+)"/g)].map((m) => m[1]));
  const event = text.find((t) => /\{"type":"event"/.test(t));
  assert.ok(event, `an error event (got ${types.join(", ")})`);
  for (const k of ['"service":"shop-web"', `"session.id":"${session}"`, '"business.flow":"checkout"', '"business.step":"pay"']) assert.ok(event.includes(k), k);
  assert.ok(text.some((t) => t.includes('"type":"transaction"') && t.includes('"op":"pageload"')), "the page-load transaction");
  assert.ok(text.some((t) => t.includes('"type":"replay_recording"')), "a replay segment");

  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await Promise.all(envelopes.map((e, i) => writeFile(join(OUT, `${i}.envelope`), e)));
  console.log(`ok: ${envelopes.length} envelopes (${[...new Set(types)].join(", ")}) written to ${OUT}`);
} finally {
  await browser.close();
}
