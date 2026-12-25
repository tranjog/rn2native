# Configuration: `.rn2native/config.json`

A native project's rn2native settings, in its `.rn2native/` folder. Other files there are covered
elsewhere:

- `agents.json`: [agents.md](agents.md).
- `checks.json`, `visual.json` and the rest: the README's table.

```json
{
  "schema": "rn2native-config/1",
  "app": {
    "name": "My App",
    "ios": { "bundle_id": "com.example.app", "project": "ios/Example.xcodeproj", "scheme": "Example" },
    "android": { "application_id": "com.example.app", "namespace": "com.example" }
  },
  "secrets": { "prefix": "APP", "rn_values": "src/config/config.json" },
  "data": { "api": "rest", "android_module": ":data" },
  "rn_checkout": "../example-rn-app",
  "rn_reference_devices": { "ios": "<simulator UDID>", "android": "<AVD name>" },
  "no_progress_cycles": 2,
  "pr_wip_limit": 2,
  "agent_timeout_minutes": 90,
  "agent_stall_minutes": 45,
  "build_timeout_minutes": 30,
  "min_free_disk_gb": 20
}
```

## `app`: the native app's identity

Everything rn2native builds, installs, generates or scaffolds takes the app's names from here.

| Key | Meaning |
|---|---|
| `name` | The name the system shows for the app: an "isn't responding" dialog naming it is the app's own failure, one naming any other app is the device's |
| `ios.bundle_id` | The iOS app's bundle identifier: what is installed, launched and seeded on a simulator |
| `ios.project` | The Xcode project, relative to the project root |
| `ios.scheme` | The scheme that builds the app |
| `ios.product` | The built `.app`'s name; the scheme's by default |
| `android.application_id` | The Android app's application id |
| `android.namespace` | The root of the project's Kotlin packages (see below) |
| `android.app_package` | The `:app` module's package; the application id by default |

The Android packages hang off `android.namespace`:

- the shared modules are `<namespace>.core`, `<namespace>.designsystem` and `<namespace>.testing`;
- each feature module is `<namespace>.feature.<feature>`, for example `com.example.feature.todayindex`;
- generated code goes in `<namespace>.core.generated` and `<namespace>.designsystem.generated`.

The feature templates use `__namespace__` and `__namespace_path__` placeholders for it.

A command that needs the identity while the block is missing or incomplete stops with
`BLOCKED app-unset` and names the keys to set.

## `secrets`: values the build injects

`shared/config/production.json` lists under `injected` the config values the repository never holds,
such as SDK keys and API tokens. The generated `AppConfig` reads each one from the build:

- **iOS:** from `ios/Config/Secrets.xcconfig` (git-ignored), as `<PREFIX>_<KEY>`;
- **Android:** from the Gradle property `<prefix>.<key>` (in `~/.gradle/gradle.properties`), or else the
  environment variable `<PREFIX>_<KEY>`.

`rn2native app build` stops with `BLOCKED config-missing` when a build would lack one. It reports
only which keys are set, never their values.

| Key | Meaning |
|---|---|
| `prefix` | Upper-case letters and digits. Default `APP`: `APP_PAYMENTS_SDK_KEY`, `app.payments_sdk_key` |
| `rn_values` | A JSON file in the RN checkout holding the public values the RN app ships with, keyed like `injected`. `rn2native config secrets` copies them into both places |

`rn_values` is only for values the RN app already commits and ships in every build, such as public
SDK keys and endpoints. Native must use the same ones. Set real secrets yourself, in the same two
places; without `rn_values`, `rn2native config secrets` stops with `BLOCKED rn-values-unset`.

## `data`: GraphQL, REST or both

How the app talks to its backend: what `rn2native gen` generates, the module features depend on, and
how traces name requests. See [data-layer.md](data-layer.md).

## `rn_storage`: the RN app's key-value store

MMKV or AsyncStorage, which instances, and where they live on each platform. It's detected from
the RN app when left out. See [storage.md](storage.md).

## The RN app

| Key | Meaning |
|---|---|
| `rn_checkout` | The React Native app's checkout, relative to the project root: the reference being ported |
| `rn_reference_devices` | The simulator (UDID) and emulator (AVD) the RN reference builds are captured on |

## Agents and gates

| Key | Meaning |
|---|---|
| `agent_timeout_minutes` | Wall-clock limit for one agent run |
| `agent_stall_minutes` | Stop a run whose transcript and command log stop changing for this long (default 45) |
| `no_progress_cycles` | Repair cycles in a row without fewer failures before the gate reports no progress |
| `pr_wip_limit` | Other open feature PRs at which a new checkpoint stops `BLOCKED pr-wip-limit` |
| `build_timeout_minutes` | Limit for one build |
| `min_free_disk_gb` | `doctor` warns below this much free disk |
