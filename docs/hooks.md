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

Further hooks (`sign-in`, `sanitize` and `rn-state`) will move the remaining app-specific steps here.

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
