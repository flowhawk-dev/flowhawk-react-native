import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AppSession, ConfigPoller, dsnFor, parseConfig, rateFor, Flowhawk, SESSION_IDLE_MS, SESSION_TAG, type MobileConfig, type SentryLike } from "./index";

const vectors = JSON.parse(readFileSync(new URL("../../schema/mobile-vectors.json", import.meta.url), "utf8"));

test("shared vectors: sample rates", () => {
  for (const v of vectors.rates) assert.equal(rateFor(vectors.config, { name: v.name, flow: v.flow, parentSampled: v.parentSampled }), v.expect, v.about);
  assert.equal(rateFor(vectors.disabledConfig, { name: "CartScreen" }), 0);
  assert.equal(rateFor(null, { name: "CartScreen" }), 1, "before the first config, send everything; the server samples it down");
});

test("shared vectors: DSNs", () => {
  for (const v of vectors.dsn) assert.equal(dsnFor(v.apiUrl, v.key, v.project), v.expect);
});

test("shared vectors: app sessions", () => {
  assert.equal(SESSION_TAG, vectors.session.tag);
  assert.equal(SESSION_IDLE_MS, vectors.session.idle_ms);
  let n = 0;
  const s = new AppSession(() => `s${++n}`);
  let id = s.id;
  for (const t of vectors.session.touches) {
    const next = s.touch(t.at);
    assert.equal(next !== id, t.new, t.about ?? `at ${t.at}`);
    id = next;
  }
});

test("configs: only well-formed ones count, and the poll interval has a floor", () => {
  assert.equal(parseConfig(null), null);
  assert.equal(parseConfig({ sampleRate: "1" }), null);
  assert.equal(parseConfig({ sampleRate: 1, screens: {}, flows: {}, poll_interval_s: 1 })!.poll_interval_s, 60);
});

function fakeFetch(answers: unknown[]) {
  const calls: { url: string; auth: string }[] = [];
  return {
    calls,
    fetch: async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.authorization! });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { ok: a !== 500, status: a === 500 ? 500 : 200, json: async () => a };
    },
  };
}

test("poller: sends the key, keeps the last good config through failures", async () => {
  const f = fakeFetch([vectors.config, 500, new Error("offline"), { nonsense: true }]);
  const errors: string[] = [];
  const p = new ConfigPoller({ apiUrl: "https://api.test/", key: "flowhawk_browser_k", service: "shop app", fetch: f.fetch, onError: (e) => errors.push(e.message) });
  assert.deepEqual(await p.refresh(), vectors.config);
  for (let i = 0; i < 3; i++) assert.deepEqual(await p.refresh(), vectors.config);
  assert.deepEqual(f.calls[0], { url: "https://api.test/v1/mobile/config?service=shop%20app", auth: "Bearer flowhawk_browser_k" });
  assert.deepEqual(errors, ["Flowhawk config answered 500", "offline"]);
});

test("init: Sentry gets the Flowhawk DSN, the service tag and a sampler that follows setFlow", async () => {
  let options: Record<string, any> = {};
  const tags: Record<string, string | undefined> = {};
  const Sentry: SentryLike = { init: (o) => (options = o), setTag: (k, v) => (tags[k] = v) };
  const f = fakeFetch([vectors.config]);
  Flowhawk.init(Sentry, { apiUrl: "https://api.test", key: "flowhawk_browser_k", project: "3", service: "shop-app", release: "shop-app@1.6.0", sentry: { enableAutoSessionTracking: true, initialScope: { tags: { team: "mobile" } } }, fetch: f.fetch });
  assert.equal(options.dsn, "https://flowhawk_browser_k@api.test/3");
  assert.equal(options.release, "shop-app@1.6.0");
  assert.equal(options.enableAutoSessionTracking, true);
  assert.deepEqual(options.initialScope, { tags: { team: "mobile", service: "shop-app", "session.id": Flowhawk.sessionId() } });
  assert.equal(options.tracesSampler({ name: "CartScreen" }), 1, "no config yet");
  await Flowhawk.refresh();
  assert.equal(options.tracesSampler({ name: "CartScreen" }), 0.5);
  assert.equal(options.tracesSampler({ transactionContext: { name: "SettingsScreen" } }), 0.1);
  Flowhawk.setFlow("search", "results");
  assert.deepEqual(tags, { "business.flow": "search", "business.step": "results" });
  assert.equal(options.tracesSampler({ name: "CartScreen" }), 0.8);
  assert.equal(options.tracesSampler({ name: "CartScreen", parentSampled: false }), 0);
  Flowhawk.clearFlow();
  assert.deepEqual(tags, { "business.flow": undefined, "business.step": undefined });
  assert.equal(options.tracesSampler({ name: "CartScreen" }), 0.5);
  assert.deepEqual(Flowhawk.config() as MobileConfig, vectors.config);
  Flowhawk.close();
});

test("init: every event and transaction carries the app session, which turns over after 30 idle minutes", async () => {
  let options: Record<string, any> = {};
  const tags: Record<string, string | undefined> = {};
  let now = 1_000_000;
  let n = 0;
  const session = new AppSession(() => `s${++n}`, SESSION_IDLE_MS, () => now);
  const seen: unknown[] = [];
  const Sentry: SentryLike = { init: (o) => (options = o), setTag: (k, v) => (tags[k] = v) };
  Flowhawk.init(Sentry, {
    apiUrl: "https://api.test", key: "k", project: "3", service: "shop-app", session, fetch: fakeFetch([vectors.config]).fetch,
    sentry: { beforeSend: (e: unknown) => (seen.push(e), e) },
  });
  assert.equal(options.initialScope.tags["session.id"], "s1");
  assert.deepEqual(options.beforeSend({ message: "x" }, {}).tags, { "session.id": "s1" });
  assert.equal(seen.length, 1, "the app's own beforeSend still runs");
  now += SESSION_IDLE_MS;
  options.tracesSampler({ name: "CartScreen" });
  assert.equal(tags["session.id"], "s2", "a new session goes on the scope, for crashes too");
  assert.deepEqual(options.beforeSendTransaction({ type: "transaction", tags: { a: "1" } }, {}).tags, { a: "1", "session.id": "s2" });
  assert.equal(Flowhawk.sessionId(), "s2");
  assert.equal(options.beforeSend({ tags: { "session.id": "s1" } }, {}).tags["session.id"], "s1", "a crash from the last run keeps its session");
  Flowhawk.close();
});
