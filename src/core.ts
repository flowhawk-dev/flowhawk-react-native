// What every Flowhawk mobile SDK does the same way (Flutter, iOS and Android port this file; the shared vectors in
// packages/schema/mobile-vectors.json pin it): the DSN that points a Sentry SDK at Flowhawk, the sample rate for a
// transaction, and the remote config, polled with the app's browser key.

/** GET /v1/mobile/config (packages/schema MobileConfig). Copied, so the SDK has no dependencies. */
export type MobileConfig = {
  hash?: string;
  sampleRate: number;
  screens: Record<string, { flow: string; step: string; rate: number }>;
  flows: Record<string, number>;
  poll_interval_s: number;
};

/** The tags the server reads a flow from (setFlow), the same names as every other SDK's attributes. */
export const FLOW_TAG = "business.flow";
export const STEP_TAG = "business.step";

/** The tag every event carries its app session in; the server reads it as the session (rum.sessionId). */
export const SESSION_TAG = "session.id";
/** A session ends after this long without a transaction or event, as web analytics count sessions. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;

/** A random id, 32 hex characters. */
export function newSessionId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, "");
  let s = "";
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/**
 * The app session: one id from init until the app goes SESSION_IDLE_MS without a transaction or event, then a new
 * one. Every transaction's sampling and every event touch it, so sampled-out screens keep a session alive too.
 */
export class AppSession {
  id: string;
  private last: number | null = null;
  constructor(
    private readonly newId: () => string = newSessionId,
    private readonly idleMs = SESSION_IDLE_MS,
    private readonly clock: () => number = Date.now,
  ) {
    this.id = newId();
  }

  /** The session id at `now` (ms); a new one after the idle time. A clock that goes back keeps the session. */
  touch(now: number = this.clock()): string {
    if (this.last !== null && now - this.last >= this.idleMs) this.id = this.newId();
    this.last = this.last === null ? now : Math.max(this.last, now);
    return this.id;
  }
}

/** `https://<key>@<host>[/<path>]/<project>`: the Sentry SDK then posts envelopes to Flowhawk. */
export function dsnFor(apiUrl: string, key: string, project: string): string {
  const u = new URL(apiUrl);
  return `${u.protocol}//${key}@${u.host}${u.pathname.replace(/\/+$/, "")}/${project}`;
}

/**
 * A transaction's sample rate: a parent's decision keeps the trace whole; then the flow set with setFlow, when the
 * config knows it; then the screen's flow; then the rate for everything else. Without a config yet, everything is
 * sent and the server samples it down to the policy.
 */
export function rateFor(cfg: MobileConfig | null, t: { name: string; flow?: string; parentSampled?: boolean }): number {
  if (t.parentSampled !== undefined) return t.parentSampled ? 1 : 0;
  if (!cfg) return 1;
  if (t.flow && t.flow in cfg.flows) return cfg.flows[t.flow]!;
  const screen = cfg.screens[t.name];
  if (screen) return screen.rate;
  return cfg.sampleRate;
}

/** Only well-formed configs replace the last good one. */
export function parseConfig(v: unknown): MobileConfig | null {
  const c = v as Partial<MobileConfig> | null;
  if (!c || typeof c !== "object" || typeof c.sampleRate !== "number" || typeof c.screens !== "object" || typeof c.flows !== "object" || c.screens === null || c.flows === null) return null;
  return { ...(typeof c.hash === "string" ? { hash: c.hash } : {}), sampleRate: c.sampleRate, screens: c.screens, flows: c.flows, poll_interval_s: typeof c.poll_interval_s === "number" && c.poll_interval_s >= 10 ? c.poll_interval_s : 60 };
}

export type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Keeps the last good config; a failed check keeps it and tries again at the next interval. */
export class ConfigPoller {
  config: MobileConfig | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly o: { apiUrl: string; key: string; service: string; fetch: Fetch; onError?: (e: Error) => void }) {}

  url() {
    return `${this.o.apiUrl.replace(/\/+$/, "")}/v1/mobile/config?service=${encodeURIComponent(this.o.service)}`;
  }

  async refresh(): Promise<MobileConfig | null> {
    try {
      const res = await this.o.fetch(this.url(), { headers: { authorization: `Bearer ${this.o.key}` } });
      if (!res.ok) throw new Error(`Flowhawk config answered ${res.status}`);
      const c = parseConfig(await res.json());
      if (c) this.config = c;
    } catch (e) {
      this.o.onError?.(e as Error);
    }
    return this.config;
  }

  start() {
    const loop = async () => {
      await this.refresh();
      this.timer = setTimeout(loop, (this.config?.poll_interval_s ?? 60) * 1000);
      (this.timer as { unref?: () => void }).unref?.();
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
