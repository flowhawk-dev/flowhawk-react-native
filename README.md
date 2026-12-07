# Flowhawk for React Native

Sentry's React Native SDK pointed at Flowhawk. Sentry's SDK does the work (native crashes, JS errors, sessions for release health, screen and navigation transactions); this package adds the Flowhawk DSN, samples each screen at its business flow's rate from remote config, and tags flows the app sets itself. It behaves like the Flutter, iOS and Android wrappers; see [flowhawk.dev/docs/sending-data](https://flowhawk.dev/docs/sending-data).

Install `@sentry/react-native` (6 or later) as usual, then this package: `npm install @flowhawk/react-native`.

```ts
import * as Sentry from "@sentry/react-native";
import { Flowhawk } from "@flowhawk/react-native";

Flowhawk.init(Sentry, {
  apiUrl: "https://api.flowhawk.dev",
  key: "flowhawk_browser_…", // a browser key: it ships in the app
  project: "1", // workspace.yaml maps it to a service (sentry.projects)
  service: "shop-app",
  release: "shop-app@1.6.0",
  sentry: { integrations: [Sentry.reactNavigationIntegration()] }, // any other Sentry options
});
```

Screens whose name a business step lists as `spanName` are sampled at that flow's rate with no code. For anything else:

```ts
Flowhawk.setFlow("checkout", "pay"); // tags transactions, errors and crashes until clearFlow()
Flowhawk.clearFlow();
await Flowhawk.refresh(); // check the config now, e.g. when the app returns to the foreground
Flowhawk.config(); // the config in use, or null before the first check answers
```

Every event carries a `session.id` tag, a new one after 30 minutes without a screen, action or event, so the app's sessions show on Flowhawk's Sessions page with their screens, taps, requests and crashes.

The config (`GET /v1/mobile/config`) is checked every minute. A failed check keeps the last good config; before the first one answers, everything is sent and the server samples it down.

Tests: `npm test` (reads the shared vectors in `packages/schema/mobile-vectors.json`).
