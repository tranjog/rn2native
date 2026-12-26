# The parity probe

`rn2native parity run` compares the RN app and the native app checkpoint by checkpoint. It can't
look inside either app, so each app's E2E build has a **probe**: a small piece of code that records
the app's state and network requests where the runner can read them. The runner also sets the app's
clock and response mocks through the probe before a flow.

The probe exists only in E2E builds. Keep it out of release builds: behind a build flag in RN (such
as `__E2E__` set from `E2E=1`), and in debug-only code natively.

## Where the records live

Each app keeps its probe records in one place, set in `.rn2native/config.json`:

```json
"parity": {
  "probe": {
    "rn": { "kind": "store", "store": "rn2native-probe" },
    "native": { "kind": "files", "dir": "Documents/rn2native-probe" }
  }
}
```

| `kind` | Where | Read with |
|---|---|---|
| `store` | A store of the app's RN storage ([storage.md](storage.md)). With MMKV, its own instance named `store`. With AsyncStorage, keys starting `<store>:` in the default store | the storage adapters |
| `files` | Files under `dir` in the app's sandbox. Default `dir`: `Documents/rn2native-probe` on iOS, `files/rn2native-probe` on Android | `simctl` / `adb run-as` |

The defaults are a `store` named `rn2native-probe` for RN, which already has a storage library, and
`files` for native, which then needs no RN storage library. When both apps keep the probe in the
same place, give both the same setting: the runner reads the native records first, then RN's. The
two apps share a bundle id, so only the installed one has records.

Android reads need a debuggable build (`run-as`).

## Records

| Key (file name) | Written by | What |
|---|---|---|
| `state.json` | the app, after every navigation change, response and store change | The app's state now, as JSON. The comparator reads it at each checkpoint |
| `network-trace.jsonl` | the app, on every response | One line per request, the last 1000 or so. See [data-layer.md](data-layer.md) for the line format. `graphql-trace.jsonl` is read when this is missing |
| `persisted.json` | the native app | What the journey stored, as `rn2native-parity-persisted/1`. RN has none: its storage is dumped instead |
| `config.clock` | the runner | An ISO date-time. On every launch, the app's clock starts there and runs on |
| `config.mocks` | the runner | Response mocks, JSON: `access`, `backup`, `hold`, `empty`, `fail` (below) |

Before a flow, the runner stops the app, clears every record, and writes the control keys. An app
that finds no `state.json` at launch therefore knows it was just seeded.

### Mocks

`config.mocks` names the operations (GraphQL operation names, or REST endpoint names from
`shared/api/endpoints.json`) that the probe answers itself:

| Field | The probe… |
|---|---|
| `hold` | records the request, then never answers it, so a loading state stays on screen |
| `empty` | sends the request, then empties the top-level lists in the response |
| `fail` | never sends the request, and answers it with an error |
| `access`, `backup` | app-specific answers (an access level, or no backup on the server). The app decides what they mean |

## Seeding

Every parity run, and `rn2native app seed`, starts by seeding a fixture: `shared/e2e/fixtures/<name>.json`,
either a storage dump (`rn2native storage dump`, `rn2native-storage/1`) or an older single-store MMKV
fixture (`{ "format": "…-legacy-state/1", "mmkv": { … } }`). The runner stops the app, writes the
fixture's keys over the device's (`--merge` keeps the device's other keys), and resets the probe in
both apps' places, writing the run's clock and mocks.

Fixtures are committed, so they hold placeholders where the session's secrets were. List those keys
and their placeholders, and seeding keeps the device's own value for each. Sign the test account in
first. With no value on the device, the key is left out, and the app starts signed out.

```json
"parity": {
  "fixtures": { "keep_from_device": { "session_token": "<redacted-token>", "user_email": "test-user@example.com" } }
}
```

Anything else only the app knows, such as clearing a cache that would hide the seeded data, goes in
the `prepare-fixture` hook ([hooks.md](hooks.md)).

## The native probe

`rn2native new` makes native projects with the probe in their debug builds: `ios/Modules/Sources/Probe`
(every file `#if DEBUG`) and `android/app/src/debug/.../probe` (a no-op in `src/release`). It keeps
its records as files in the default place, and:

- records the focused route on every change of screen;
- puts the values the app reports to `AppEnvironment.parity` beside the route in `state.json`
  (`parity.report(name, value)`), and its stored values in `persisted.json` (`parity.store(name, value)`).
  Report them under the names the project's `rn-state` and `rn-persisted` hooks give the RN state;
- is the API client's `AppEnvironment.network`: the client names each request, asks it for a mock
  (`hold`, `empty`, `fail`) and records the request, which the probe writes with the route and secrets
  redacted;
- starts the app's clock (`AppEnvironment.clock`) at `config.clock`.

## An RN probe, sketched

`rn2native init` writes a probe for the app's stack in `.rn2native/probe/rn/`, with a guide to
wiring it in ([init.md](init.md#hooks-and-the-rn-probe)). The sketch below shows its core.

With MMKV:

```ts
// src/e2e/probe.ts: imported only when __E2E__ is set
import { createMMKV } from "react-native-mmkv";

const probe = createMMKV({ id: "rn2native-probe" });
const trace: string[] = [];

export const clockStart = probe.getString("config.clock"); // the app's clock reads this
export const mocks = JSON.parse(probe.getString("config.mocks") ?? "{}");

export const recordState = (state: object) => probe.set("state.json", JSON.stringify(state));
export const recordRequest = (line: object) => {
  trace.push(JSON.stringify(line));
  probe.set("network-trace.jsonl", trace.slice(-1000).join("\n"));
};
```

Call `recordState` from a navigation listener and a store subscription, debounced. Call
`recordRequest` from the network client's response hook (an Apollo link, an axios interceptor, or a
wrapper around `fetch`). With AsyncStorage, write the same keys with the `rn2native-probe:` prefix.
