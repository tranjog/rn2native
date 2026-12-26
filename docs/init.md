# rn2native init

Points rn2native at a React Native app. It reads the app's source (it never runs the app's code),
works out what the app is and what it's built with, and sets the native project up to port it.

```sh
rn2native init --rn ../my-rn-app            # writes .rn2native/analysis.json and config.json
rn2native init --rn ../my-rn-app --dry-run  # only reports
```

Run it from the native project's directory. `--rn` may be the app, or a monorepo holding it: init
finds the one workspace that depends on `react-native` or `expo`.

## What it finds

| | From |
|---|---|
| Project kind: bare, Expo managed, Expo with `ios/` and `android/` | `package.json`, the native folders |
| React Native version, TypeScript or JavaScript | `package.json`, `tsconfig.json` |
| Display name, iOS bundle id, Android application id, version | Expo's `app.json` (or literal values in `app.config.js/ts`); `app.json`'s `displayName`; the Xcode project's Release configuration of the app target, with `$(PRODUCT_NAME:rfc1034identifier)` and the like resolved; `android/app/build.gradle(.kts)` |
| The RN app's iOS scheme | the one `ios/*.xcworkspace` |
| Android build types | `android/app/build.gradle(.kts)` |
| Libraries, by category: navigation, storage, state, data, auth, purchases, push, analytics, crash reporting, media, camera, maps, location, i18n, styling, UI, device | `package.json`, read against [`defaults/rn-libraries.json`](../defaults/rn-libraries.json) |
| Storage rn2native reads and seeds on devices (MMKV, AsyncStorage) | `package.json`, `android/gradle.properties` |
| Source folders | top-level folders holding JS or TS sources |

Each fact in `analysis.json` names the files it came from.

## What it writes

`config.json` gets each key the analysis implies that the project hasn't set:

- `app`:
  - `name`, `ios.bundle_id` and `android.application_id` are the RN app's own: the native app ships as its update.
  - `ios.project` and `ios.scheme` name the native Xcode project after the app.
  - `android.namespace` is the application id, lower-cased.
- `rn_checkout`, `rn_ios_scheme` and `rn_storage`.
- `data.api`: `graphql`, `rest` or `both`, from the data libraries.
- `rn_sources.source_dirs`.

A key the project already set is never changed. When the analysis found something else, init reports
it in `config_differs`.

## When it asks

When the source doesn't settle something, init asks instead of guessing. Examples: a bundle id that
differs between targets, several workspaces, or no app package. It still writes what it could, then
returns BLOCKED with one failure per question. Each failure names the config key that answers it.
Set the key and run init again.

## Notes

`notes` lists what the port will have to handle by hand, without blocking:

- storage rn2native can't read on a device yet (Realm, SQLite, the Keychain…);
- native libraries the table doesn't know;
- an Expo managed app, which needs `npx expo prebuild` before its reference build.

## Teaching it a library

The library table is data. A row gives a package (or a prefix ending in `*`), its category and role,
and the iOS and Android counterparts. Add a row for a library rn2native doesn't know, no code needed.
