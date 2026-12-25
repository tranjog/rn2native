# The RN app's storage: MMKV or AsyncStorage

A port keeps the user's data. The native app reads what the RN app stored, once, the first time
it runs (the importer).

rn2native reads and writes that store on a simulator or emulator from the host. It does this to:

- capture what the RN app stored, as the reference the importer must match;
- seed a known state before a flow, so a journey starts from the same data on RN and native.

It reads and writes the store's files directly, without the RN app or the library running. Two
stores are supported:

| Store | Detected from | Where it lives |
|---|---|---|
| [react-native-mmkv](https://github.com/mrousavy/react-native-mmkv) | `react-native-mmkv` in `package.json` | iOS `Documents/mmkv/<instance>` and `<instance>.crc`; Android `files/mmkv/…` |
| [AsyncStorage](https://react-native-async-storage.github.io) v1–v3, default export | `@react-native-async-storage/async-storage` | iOS: `Library/Application Support/<bundle id>/RCTAsyncLocalStorage_V1/manifest.json`; Android: the SQLite `databases/RKStorage` (v1/v2), or Room's `databases/AsyncStorage` (v3, or v2 with next storage) |
| AsyncStorage v3 `createAsyncStorage(name)` | listed in config | SQLite `async-storage/databases/<name>/<name>.sqlite`, under Application Support (iOS) or the files dir (Android) |

When the app uses both, MMKV wins detection; set `rn_storage` to choose. Android access goes
through `run-as`, so it needs a debuggable build. iOS works on any simulator build.

## Configuration

Detection reads `reference/rn/package.json` (and `android/gradle.properties` for v2's
`AsyncStorage_useNextStorage`). Set `rn_storage` in `.rn2native/config.json` to override it, or to
name the stores detection can't see:

```json
"rn_storage": { "kind": "mmkv", "mmkv": { "instances": ["mmkv.default", "user-settings"] } }
```

```json
"rn_storage": { "kind": "async-storage", "async_storage": { "android_default": "room", "instances": ["user-1234"] } }
```

| Key | Meaning |
|---|---|
| `kind` | `mmkv` or `async-storage` |
| `mmkv.instances` | The MMKV instance ids the app opens (default `mmkv.default`) |
| `mmkv.dir` | `{ "ios": …, "android": … }` when the app passes MMKV a custom path |
| `async_storage.android_default` | `rkstorage` (v1/v2) or `room` (v3, or v2 with next storage) |
| `async_storage.instances` | v3 `createAsyncStorage` names |

`rn2native storage detect` prints what applies.

## Commands

```sh
rn2native storage dump --device <id> --out evidence/rn-storage.json
rn2native storage seed fixture.json --device <id> [--merge]
```

**`dump`** writes every store as `rn2native-storage/1`:

```json
{
  "schema": "rn2native-storage/1",
  "kind": "async-storage",
  "stores": { "default": { "user": { "type": "string", "value": "{\"id\":7}" } } }
}
```

MMKV values can also be `varint`, `double` or `bytes` (base64). MMKV doesn't record types, so a
value reads as a string when it decodes as one. AsyncStorage values are always strings.

A dump holds whatever the app stored, session tokens included:

- write it under `evidence/` (git-ignored), never into the repository;
- sanitize it before it becomes a fixture: replace tokens and real user data.

**`seed`:**

- stops the app, then writes each store in the fixture;
- `--merge` replaces only the fixture's keys and keeps the rest, such as the device's session;
- without `--merge`, each store holds exactly the fixture.

Two AsyncStorage cases need care:

- **Room's database (`databases/AsyncStorage`, v3 instances):** it must already exist, so launch
  the app once before seeding. RKStorage is created when missing.
- **SQLite side files:** a SQLite store is written as one file, with its WAL folded in, and its
  side files are removed.

## The native importer

The importer reads the same files, in the native app's first launch:

- **MMKV:** add the MMKV SDK at the RN app's MMKV core version, and open the same instance ids
  in the same directory. Native MMKV reads them unchanged.
- **AsyncStorage on iOS:**
  - parse `manifest.json`;
  - read each `null` entry from the file named by its key's MD5 (lowercase hex);
  - delete the directory only after the import is saved.
- **AsyncStorage on Android:** open the SQLite database read-only (RKStorage's `catalystLocalStorage`,
  or Room's `Storage`; both have `key` and `value` columns). Don't run Room's migrations on it.

Test the importer against a `storage dump` from the RN app, and keep a fixture that covers every key
the app reads.
