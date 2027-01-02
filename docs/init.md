# rn2native init

Points rn2native at a React Native app. It reads the app's source (it never runs the app's code),
works out what the app is and what it's built with, and sets the native project up to port it.

```sh
rn2native init --rn ../my-rn-app            # writes .rn2native/analysis.json and config.json
rn2native init --rn ../my-rn-app --dry-run  # only reports
```

Run it from the native project's directory. `--rn` may be the app, or a monorepo holding it: init
finds the one workspace that depends on `react-native` or `expo`.

`rn2native start` runs init for you, as the first step of the guided setup. It asks each question
init leaves open and writes your answer to the config key it names.

## What it finds

| | From |
|---|---|
| Project kind: bare, Expo managed, Expo with `ios/` and `android/` | `package.json`, the native folders |
| React Native version, TypeScript or JavaScript | `package.json`, `tsconfig.json` |
| Display name, iOS bundle id, Android application id, version | Expo's `app.json` (or literal values in `app.config.js/ts`); `app.json`'s `displayName`; the Xcode project's Release configuration of the app target, with `$(PRODUCT_NAME:rfc1034identifier)` and the like resolved; `android/app/build.gradle(.kts)` |
| The RN app's iOS scheme | the one `ios/*.xcworkspace` |
| Android build types | `android/app/build.gradle(.kts)` |
| Libraries, by category: navigation, storage, state, data, auth, purchases, push, analytics, crash reporting, media, camera, maps, location, i18n, styling, UI, device | `package.json`, read against [`defaults/rn-libraries.json`](https://github.com/tranjog/rn2native/blob/main/defaults/rn-libraries.json) |
| Storage rn2native reads and seeds on devices (MMKV, AsyncStorage) | `package.json`, `android/gradle.properties` |
| Source folders | top-level folders holding JS or TS sources |
| Navigation: the routes, the navigator holding each, which are behind sign-in, each screen's root test ID | React Navigation (JSX `<N.Screen>` in `<N.Navigator>`/`<N.Group>`, and the static `screens`/`groups` config), Expo Router (the files under `app/`, `<Stack.Protected guard>`, `<Redirect>`), Wix Navigation (`registerComponent`, `setRoot`). Route names given as constants (`Routes.Home`, enums) are resolved |
| The screen each session launches on, and its test ID | the root navigator's initial route (or first), followed into nested navigators; for Expo Router, the `index` route |
| The pattern of screens' root test IDs (`HomeScreen`, `home_root`, …) | what most root test IDs share around the screen name |
| The stores holding the app's state | Redux `configureStore`/`createStore`, Zustand `create`, a MobX State Tree root model, MobX classes, Jotai and Recoil atoms |
| The network clients and their base URLs | `axios.create`, `new ApolloClient`/`HttpLink`, urql, graphql-request, ky, `fetch`, Supabase |
| The REST endpoints the app calls | `get`/`post`/… on axios, its instances, ky or an `api`/`client` object, and `fetch(url, { method })`, with literal or template URLs (`${API}/users/${id}` → `/users/:id`) |
| The GraphQL operations | `gql`/`graphql` tags and `.graphql` files: name, type, variables |
| How a user signs in | a GraphQL mutation or REST POST named like log in, sign in or authenticate; Supabase, Firebase, Amplify, Auth0 or AppAuth calls |
| The storage keys that hold the session | writes to MMKV, AsyncStorage, Expo SecureStore, encrypted storage or the Keychain whose key reads like a token, session, JWT or e-mail. Storage wrappers count too: a function that passes its first parameter as a store write's key (`saveString(key, value)`) |

Each fact in `analysis.json` names the files it came from.

## What it writes

`config.json` gets each key the analysis implies that the project hasn't set:

- `app`:
  - `name`, `ios.bundle_id` and `android.application_id` are the RN app's own: the native app ships as its update.
  - `ios.project` and `ios.scheme` name the native Xcode project after the app.
  - `android.namespace` is the application id, lower-cased.
- `rn_checkout`, `rn_ios_scheme` and `rn_storage`, and `rn_app_dir` when the app is below its repository's top.
- `data.api`: `graphql`, `rest` or `both`, from the data libraries.
- `rn_sources.source_dirs`.
- `launch`: `{ "signed-in": { screen, test_id }, "signed-out": { … } }`. `rn2native app launch` waits for these test IDs, the parity runner names the launch checkpoint after the signed-in screen, and a manifest state with no `entry` starts on its session's screen.
- `parity.fixtures.keep_from_device`: each session key in the key-value store, with a placeholder. Fixtures hold the placeholder, and seeding keeps the device's own value.
- `shared/api/endpoints.json`, for a REST app without one: the endpoints found, each named (`GET /products/:id` → `GetProduct`; [data-layer.md](data-layer.md)).
- `rn_sources`: `source_dirs`, and what the content generators read:
  - `theme`: the objects that hold mostly colors, font families and sizes, wherever they're defined (a theme object's `colors`, a `palette` module, an Expo template's `Colors`). Fonts and sizing next to the colors win.
  - `assets`: the folders holding images, fonts, sounds and videos, and the kind folders (`images/`, `fonts/`) and `components/` their keys leave out.
  - `strings.exclude`: the theme's folder, and modules most of whose strings are screens' test IDs.
  - `strings.locale`: the i18n library's English locale module or JSON file (else the first), whose entries are the copy.
  - `config`: the one JSON file of settings the app imports, its keys split into `public` and `injected` by name (keys, secrets, tokens, DSNs are injected).
- `screen_test_id`: the root test ID pattern, the screen name as its group. A flow that waits for a matching ID arrives on that screen, which is a checkpoint boundary.

A key the project already set is never changed. When the analysis found something else, init reports
it in `config_differs`.

### Hooks and the RN probe

init also writes starting points for the steps that depend on the app's stack. A file the project
already has is never replaced (`scaffold.kept` lists them).

| File | Built from |
|---|---|
| `.rn2native/hooks/sign-in` | The sign-in it found: the app's own GraphQL mutation document, its REST login path and fields, or Supabase's password grant. It seeds the session keys the app writes, each with what it holds (token, refresh token, e-mail). Not written for an auth SDK that keeps its own native session. |
| `.rn2native/hooks/rn-state` | The probe's `{ route, stores }`, without ids, timestamps and tokens. |
| `.rn2native/hooks/rn-persisted` | The storage dump, JSON values parsed, without the session keys and volatile fields. |
| `.rn2native/probe/rn/rn2native-probe.ts` | The RN parity probe for the app's storage (MMKV or AsyncStorage), state library, router and network clients (an Apollo link, axios interceptors, a `fetch` wrapper), with the endpoint names from `shared/api/endpoints.json`. |
| `.rn2native/probe/rn/PROBE.md` | Where to wire the probe in: each step names the file and line the analysis found. |

Each file opens with what to review. They come from reading the code, not running it: check a
token's format (a `Bearer ` prefix, a JSON session) and which state fields matter before relying
on them. When the app reads its API's URL at run time, the sign-in hook takes it from
`RN2NATIVE_API_URL`, and init notes so.

### Sessions

A screen is signed in or signed out when the navigator renders it under a condition on the session: `isSignedIn ? … : …`, `token && …`, `user == null`, a static group's `if: useIsSignedIn`, or Expo Router's `guard`. The names the condition reads decide which: words like signed in, logged in, token, session or user mean signed in, and words like guest or signed out mean signed out. A `!` flips it. When no screen is rendered on such a condition, init asks which screen a signed-out user sees.

## When it asks

When the source doesn't settle something, init asks instead of guessing. Examples: a bundle id that
differs between targets, several workspaces, or no app package. It still writes what it could, then
returns BLOCKED with one failure per question. Each failure names the config key that answers it.
Set the key and run init again.

## The reference pin

The RN reference builds are made from one commit of the RN app, which the native project pins at
`reference/rn`. When the RN app is a git checkout with an `origin` remote and the project pins
nothing yet, `init` stages that pin: a submodule entry in `.gitmodules` with the origin's URL, and
the checkout's current commit at `reference/rn`. Nothing is cloned or committed: commit it with
`.rn2native/`. `data.reference` says what was pinned, or why nothing was.

## Notes

`notes` lists what the port will have to handle by hand, without blocking:

- storage rn2native can't read on a device yet (Realm, SQLite, the Keychain…);
- native libraries the table doesn't know;
- an Expo managed app: its reference build generates `ios/` and `android/` with `expo prebuild` in the RN checkout;
- an auth SDK that keeps its session in its own native storage (Firebase, Amplify, Auth0, AppAuth). rn2native can't write that session, so flows sign in through the app's sign-in screens;
- session values only in secure storage, which fixtures can't hold;
- no sign-in found: write the `sign-in` hook by hand ([hooks.md](hooks.md));
- no theme found: set `rn_sources.theme` by hand;
- copy kept in i18n locale files (i18next, react-intl, i18n-js, Lingui): rn2native extracts the copy written in the code, so the locale files are carried over by hand for now;
- a JSON config with secrets: check the `public`/`injected` split.

## Teaching it a library

The library table is data. A row gives a package (or a prefix ending in `*`), its category and role,
and the iOS and Android counterparts. Add a row for a library rn2native doesn't know, no code needed.
