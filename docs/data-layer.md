# The data layer: GraphQL, REST, or both

rn2native ports an RN app whatever it uses to talk to its backend:

- **GraphQL:** Apollo Client, urql or Relay.
- **REST:** `fetch`, axios, ky or a generated client.
- **Server state:** TanStack Query or SWR, over either of the above.

Two things depend on the choice: what `rn2native gen` generates, and how the probe's network trace
names each request. Set it in `.rn2native/config.json` ([configuration.md](configuration.md)):

```json
"data": { "api": "rest", "android_module": ":data" }
```

```json
"data": {
  "api": "graphql",
  "android_module": ":graphql",
  "graphql": { "ios_codegen_config": "ios/apollo-codegen-config.json", "ios_output": "ios/Modules/Sources/APIGraphQL" }
}
```

| Key | Meaning |
|---|---|
| `api` | `rest` (default), `graphql`, or `both` for an app that uses each |
| `android_module` | The Gradle module every feature module depends on for its data; the feature template's `__data_module__` (default `:data`) |
| `graphql.ios_codegen_config` | Apollo iOS codegen's config. `rn2native gen apollo-ios` runs it, and `ci` checks the output is current |
| `graphql.apollo_version` | The Apollo iOS version to generate for. Default: the `apollo-ios` pin in the iOS package's `Package.resolved`. The codegen is built at that version on first use, in rn2native's cache (`RN2NATIVE_CACHE`, default `~/Library/Caches/rn2native`), so a REST app never fetches Apollo |
| `graphql.ios_output` | Where that codegen writes. It is generated code: never hand-edited, linted or reviewed, and the gate rejects edits to it |

## Native counterparts

Pick the native stack that matches what the RN app does, not its library's name. The plan
(`port-plan`) records the choice per project, and the architecture docs (`docs/architecture-*.md`)
hold it for every feature.

| RN | iOS | Android |
|---|---|---|
| Apollo Client / urql / Relay | Apollo iOS, operations in `shared/graphql/` | Apollo Kotlin, the same operations |
| `fetch` / axios / ky | `URLSession` with `async`/`await` and `Codable`, behind a small API client | Ktor client or Retrofit + OkHttp, with kotlinx.serialization |
| TanStack Query / SWR | The API client plus a store or repository per resource that caches, dedupes in-flight requests and refetches when it goes stale (an `@Observable` model) | The same, as a repository exposing `StateFlow` |

TanStack Query has no native twin, and doesn't need one: port what the app *relies on* from it.

- Its cache keys become a repository's.
- `staleTime` and refetch-on-focus become explicit refresh triggers.
- Optimistic updates become a write that updates the store before the request returns, and rolls
  it back on failure.

Port the RN app's own retry and invalidation rules as they are. Don't use the library's defaults.

## Naming REST endpoints: `shared/api/endpoints.json`

GraphQL operations carry names. REST requests don't, so the trace names them:

```json
{
  "endpoints": [
    { "name": "User", "method": "GET", "path": "/users/:id" },
    { "name": "CreatePost", "method": "POST", "path": "/posts" }
  ]
}
```

A request matching an entry takes its `name`, and its `:placeholders` become `params`. Any other
request is named by its method and path, with id-like segments (numbers, UUIDs, long tokens) read
as `:id`: `GET /posts/:id/comments`.

List the endpoints the app calls. Names make the trace diff readable, and they're how flows and
`parity-ignore.json` refer to a request. `rn2native init` writes a first list from the calls it
finds in the RN code (axios and its instances, ky, `fetch`): `GET /products/:id` is named
`GetProduct`, `POST /auth/login` `AuthLogin`. Check the names, and add the calls it couldn't read
(URLs built at run time).

## The probe's network trace

The probe records the app's requests in `network-trace.jsonl`, one line each.
(`graphql-trace.jsonl`, from older probes, is still read.) The RN app and the native app record
the same thing, and the trace comparison checks it in three ways:

- each checkpoint's requests have the same names, counts and variables;
- they are tied to the same routes;
- writes come in the same order.

A GraphQL line:

```json
{"operationName": "Viewer", "operationType": "query", "route": "home", "variables": {}, "errors": null}
```

An HTTP line:

```json
{"kind": "http", "method": "POST", "url": "https://api.example.com/posts?draft=1", "body": {"title": "Hi"}, "status": 201, "route": "compose"}
```

An HTTP request's variables are its `params`, `query` and `body`. `GET`, `HEAD` and `OPTIONS` count
as reads (queries) and every other method as a write (mutation), so reads sent back to back may
arrive in either order. A status of 400 or more counts as an error.

Both sides follow the same recording rules:

- Redact tokens and passwords before writing a line.
- Leave timestamps in. The comparison strips them itself.

Where to record each request:

- **RN with `fetch` or axios:** wrap `fetch`, or add an axios interceptor, in the `E2E=1` build only.
- **RN with TanStack Query:** record at the query function's `fetch`/axios call, not the query cache,
  because the trace is about what reaches the network.
- **Native:** record at the API client (`URLSession` delegate, OkHttp/Ktor interceptor) or Apollo's
  interceptor, in debug builds only.

A variable that carries a whole JSON document as a string (a sync payload, say) can be compared
parsed. Ids and the row order in its lists are ignored with an owner-approved rule in
`.rn2native/parity-ignore.json`:

```json
"traceJsonVariables": {
  "SyncProgress": { "payload": { "unordered_lists": ["items"], "drop_keys": ["id"] } }
}
```

## Response mocks with REST

The `hold`, `empty` and `fail` mocks are keyed by name: GraphQL operation names, or the endpoint
names above. The native probe has to recognise the same names, so it reads `shared/api/endpoints.json`
to name each request before it checks the mocks.
