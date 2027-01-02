# Project hooks

Some steps only the project can do: they depend on how its app stores data, signs in, or caches
what it loaded. rn2native runs those steps as **hooks**: executables in `.rn2native/hooks/`, named
after the step, written in any language.

A hook reads one JSON value on stdin and prints one JSON value on stdout. It exits 0 when it
succeeds. On any other exit code, rn2native stops the step and shows the last line of the hook's
stderr. Every hook is optional: rn2native has a default for each step.

Hooks run in the project root and get sensitive data: session tokens, users' progress. Write nothing
of it to stdout beyond the answer, and nothing to stderr.

| Hook | When | Input | Output | Without it |
|---|---|---|---|---|
| `prepare-fixture` | Seeding a fixture, before anything is written ([parity-probe.md](parity-probe.md#seeding)) | `{ platform, merge, fixture, device, seed }`: the fixture, the device's storage now, and what rn2native would write (each a `rn2native-storage/1` dump) | `{ "stores": { "<store>": { "<key>": <value> } } }`: what to write, each store whole | `seed` is written |
| [`sign-in`](#sign-in) | `rn2native app sign-in`, and a parity run of a flow that starts signed in | The account, the device and its storage (below) | `{ seed, secrets, data }`, or `{ failure }` | `app sign-in` is BLOCKED |
| [`sanitize`](#sanitize) | A parity run keeps RN's storage after a journey (`persisted.json`) | The storage dump (`rn2native-storage/1`), session keys already back to their placeholders | The dump to keep | The dump is kept as it is |
| [`rn-state`](#rn-state) | Comparing a checkpoint's state | `{ "state": <the RN probe's raw state.json> }` | The comparable state | The state is compared as it is |
| [`rn-persisted`](#rn-persisted) | Comparing what a journey stored | `{ "dump": <RN's persisted.json> }` | The comparable record | The dump is compared as it is |

`rn2native init` writes a first `sign-in`, `rn-state` and `rn-persisted` for the app's stack
([init.md](init.md#hooks-and-the-rn-probe)). The example project has a sample of each: [`examples/myapp/.rn2native/hooks/`](https://github.com/tranjog/rn2native/tree/main/examples/myapp/.rn2native/hooks).

## sign-in

Signs the test account in on a device without the app's sign-in screens, which the native app
doesn't have until they're ported. The hook authenticates against the app's server however the app
does (REST, GraphQL, a vendor SDK) and returns the storage the RN app's own sign-in leaves behind.
rn2native merges it over the device's RN storage. On its next launch the native app imports that
session as it imports an RN user's on upgrade, and an RN build reads it as its own.

An app that signs in on the device, with no server (a demo or offline app whose login stores a token
it makes up), gets a `local` sign-in from `init`: the hook stores the same keys, with a placeholder
token and the account's e-mail, and calls nothing. `init` takes a sign-in as local when a token key
is written, directly or through a storage hook's setter, in a function with no `await`, `.then`,
`fetch` or HTTP call, and the app has no server sign-in.

Input:

```json
{
  "device": { "id": "emulator-5554", "platform": "android" },
  "account": { "MAESTRO_TEST_EMAIL": "…", "MAESTRO_TEST_PASSWORD": "…" },
  "app_version": "2.4.0",
  "backup": null,
  "progress": null,
  "storage": { "schema": "rn2native-storage/1", "kind": "mmkv", "stores": { … } }
}
```

- `account`: the `MAESTRO_*` values, from the environment or `.env`.
- `app_version`: the installed build's version, or null. For apps that drop storage another version wrote.
- `backup`: `"empty"` when the run mocks a server holding no saved data for the account. An app that
  restores a server backup at sign-in should then restore none.
- `progress`: the fixture the run seeds next, or null. It's what the device will hold when the app
  starts, so an app that reads stored data at sign-in reads this, not `storage`.
- `storage`: the device's RN storage now, or null when it can't be read.

Output, when it signs in:

```json
{ "seed": { "schema": "rn2native-storage/1", "kind": "mmkv", "stores": { "mmkv.default": { "auth_token": { "type": "string", "value": "…" } } } },
  "secrets": ["<the token>", "<the refresh token>"],
  "data": { "user_id": 7 } }
```

`seed` is merged over the device's storage, so other keys stay. `secrets` are redacted from every
message rn2native prints. `data` is shown in the command's result; it must hold no secret.

When it can't sign in, it still exits 0 and says why: `{ "failure": { "status": "FAIL", "message": "…" } }`.
Use `FAIL` when the server refused the account, and `INFRA` when it couldn't be reached. `id` is optional.

## sanitize

Has the last word on what a parity run keeps of RN's storage after a journey (`persisted.json`):
drop personal fields, or anything else that shouldn't be kept. Session keys listed in
`parity.fixtures.keep_from_device` are back to their placeholders before the hook sees the dump.

## rn-state

The RN probe records the app's raw state: its stores, the navigation route, whatever the app keeps.
The native app's probe records the state both apps must agree on, in a shape the project chooses.
`rn-state` turns the first into the second. The checkpoint compares only what it returns, so it
should leave out ids, timestamps and anything else that changes from run to run.

The output's `schema` names the comparable shape: `rn2native-parity-state/1`, or the project's own
`parity.state_schema` in `.rn2native/config.json`. A state that already has that schema (the native
probe's) is compared as it is. `route` is the screen, which the route gates compare on their own. A
navigation route recorded whole (`{ "current": …, "path": … }`) counts as its `current`.

Numbers that differ by how fast the driver taps (a timer paused a second later) can be compared
within a margin: `"tolerance": { "<state path>": <margin> }` in `.rn2native/parity-ignore.json`.

## rn-persisted

Like `rn-state`, for what a journey stored: the input is RN's storage dump, and the output the
comparable record, with `schema` `rn2native-parity-persisted/1` or the project's
`parity.persisted_schema`. The native probe writes that record itself.

The one `init` writes leaves out the session's keys and the keys that hold React Navigation's saved
state (its state-persistence recipe: a constant such as `PERSISTENCE_KEY`, or a key such as
`NAVIGATION_STATE`). The saved state is the screen stack the app was on, which a native app keeps its
own way; many apps restore it only in development builds. `init` lists the keys it found as
`navigation_state_keys`.

## Example: clearing a cache

An app that keeps a snapshot of its stores under `root` reloads a user's progress only when the
snapshot's cached copy is empty. A fixture that replaces the progress must empty that cache:

```js
#!/usr/bin/env node
// .rn2native/hooks/prepare-fixture
let input = "";
process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
  const { seed, fixture } = JSON.parse(input);
  const store = seed.stores["mmkv.default"];
  const replacesProgress = Object.keys(fixture.stores["mmkv.default"] ?? {}).some((key) => key.startsWith("user_progress_"));
  if (store?.root?.type === "string" && replacesProgress) {
    const root = JSON.parse(store.root.value);
    if (root.progressStore) root.progressStore.cached = [];
    store.root = { type: "string", value: JSON.stringify(root) };
  }
  process.stdout.write(JSON.stringify({ stores: seed.stores }));
});
```
