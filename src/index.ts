// Flowhawk for React Native. Sentry's React Native SDK does the work (crashes, errors, sessions for release health,
// screen and navigation transactions); this points it at Flowhawk, samples each transaction at its business flow's
// rate from remote config, and tags a flow the app sets itself:
//
//   import * as Sentry from "@sentry/react-native";
//   import { Flowhawk } from "@flowhawk/react-native";
//   Flowhawk.init(Sentry, { apiUrl: "https://api.flowhawk.dev", key: "flowhawk_browser_…", project: "1", service: "shop-app", release: "shop-app@1.6.0" });
//   Flowhawk.setFlow("checkout", "pay");   // screens the business map names need nothing
import { AppSession, ConfigPoller, dsnFor, FLOW_TAG, rateFor, SESSION_TAG, STEP_TAG, type Fetch, type MobileConfig } from "./core";

export { dsnFor, rateFor, parseConfig, ConfigPoller, AppSession, FLOW_TAG, STEP_TAG, SESSION_TAG, SESSION_IDLE_MS, type MobileConfig } from "./core";

/** The part of @sentry/react-native this uses, so any version from 6 on fits and tests pass a fake. */
export type SentryLike = {
  init(options: Record<string, unknown>): unknown;
  setTag(key: string, value: string | undefined): void;
};

type Event = { tags?: Record<string, unknown> } & Record<string, unknown>;
type BeforeSend = (event: Event, hint: unknown) => Event | null | PromiseLike<Event | null>;
type SamplingContext = { name?: string; parentSampled?: boolean; transactionContext?: { name?: string; parentSampled?: boolean } };

export type FlowhawkOptions = {
  /** Flowhawk's API, e.g. https://api.flowhawk.dev. */
  apiUrl: string;
  /** A browser key (Settings > API keys): apps ship it, so it can only send telemetry and read this config. */
  key: string;
  /** The Sentry project number in the DSN; workspace.yaml maps it to a service (sentry.projects). */
  project: string;
  /** The service name in Flowhawk; sent as the `service` tag, and the config is this service's. */
  service: string;
  release?: string;
  environment?: string;
  /** More Sentry options (integrations, beforeSend, replay); dsn, tracesSampler and the service and session tags are set here. */
  sentry?: Record<string, unknown>;
  /** For tests; defaults to the global fetch. */
  fetch?: Fetch;
  /** For tests: the session's clock and ids. */
  session?: AppSession;
};

let poller: ConfigPoller | null = null;
let sentry: SentryLike | null = null;
let current: { flow: string; step: string } | null = null;
let session: AppSession | null = null;

/**
 * Every event and transaction touches the session and carries its id, unless it already has one (the scope's, or a
 * crash written in an earlier run of the app). A user's own hook runs after.
 */
function withSession(s: AppSession, user: unknown): BeforeSend {
  const next = typeof user === "function" ? (user as BeforeSend) : null;
  return (event, hint) => {
    const id = s.touch();
    if (!event.tags?.[SESSION_TAG]) event.tags = { ...event.tags, [SESSION_TAG]: id };
    return next ? next(event, hint) : event;
  };
}

export const Flowhawk = {
  /** Starts Sentry pointed at Flowhawk and starts checking the remote config (every minute). */
  init(Sentry: SentryLike, o: FlowhawkOptions) {
    poller?.stop();
    sentry = Sentry;
    current = null;
    poller = new ConfigPoller({ apiUrl: o.apiUrl, key: o.key, service: o.service, fetch: o.fetch ?? (globalThis.fetch as unknown as Fetch), onError: () => undefined });
    const p = poller;
    const extra = o.sentry ?? {};
    const scope = (extra.initialScope ?? {}) as { tags?: Record<string, string> };
    const s = (session = o.session ?? new AppSession());
    Sentry.init({
      ...extra,
      beforeSend: withSession(s, extra.beforeSend),
      beforeSendTransaction: withSession(s, extra.beforeSendTransaction),
      dsn: dsnFor(o.apiUrl, o.key, o.project),
      ...(o.release ? { release: o.release } : {}),
      ...(o.environment ? { environment: o.environment } : {}),
      // Crashes are written from the scope when the app dies, so it carries the session id too.
      initialScope: { ...scope, tags: { ...scope.tags, service: o.service, [SESSION_TAG]: s.id } },
      tracesSampler: (ctx: SamplingContext) => {
        const before = s.id;
        if (s.touch() !== before) Sentry.setTag(SESSION_TAG, s.id);
        return rateFor(p.config, { name: ctx.name ?? ctx.transactionContext?.name ?? "", flow: current?.flow, parentSampled: ctx.parentSampled ?? ctx.transactionContext?.parentSampled });
      },
    });
    p.start();
  },

  /** Puts what happens next in a flow and step of the business map, until clearFlow: transactions, errors and crashes. */
  setFlow(flow: string, step: string) {
    current = { flow, step };
    sentry?.setTag(FLOW_TAG, flow);
    sentry?.setTag(STEP_TAG, step);
  },

  clearFlow() {
    current = null;
    sentry?.setTag(FLOW_TAG, undefined);
    sentry?.setTag(STEP_TAG, undefined);
  },

  /** Checks the remote config now, e.g. when the app comes back to the foreground. */
  refresh(): Promise<MobileConfig | null> {
    return poller ? poller.refresh() : Promise.resolve(null);
  },

  /** The current app session's id: it changes after 30 minutes without a screen, action or event. */
  sessionId(): string | null {
    return session?.id ?? null;
  },

  /** The config in use, or null before the first check answers. */
  config(): MobileConfig | null {
    return poller?.config ?? null;
  },

  close() {
    poller?.stop();
    poller = null;
  },
};
