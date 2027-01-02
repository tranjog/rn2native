# Configuration: `.rn2native/config.json`

A native project's rn2native settings live in its `.rn2native/` folder. This page covers
`config.json`. The other files:

| File | What it holds | Default |
|---|---|---|
| `config.json` | The app's ids and packages, secret names, data layer, the RN checkout, reference devices, where checks run, timeouts and the WIP limit: this page | none: `rn2native init` writes it |
| `analysis.json` | What `rn2native init` found, each fact with the files it came from ([init.md](init.md)) | written by `init` |
| `agents.json` | Which agent CLI runs each role, at which tier, with which tool set ([agents.md](agents.md)) | `defaults/agents.json` (tiers only: the agent is the one rn2native was started from, or the only one installed) |
| `checks.json` | The checks `rn2native ci`, the pre-push hook and the GitHub workflow run | `defaults/checks.json` (for the layout `rn2native new` writes) |
| `visual.json` | Visual gate masks and allowlist | `defaults/visual.json` |
| `agent-excludes` | RN paths agent worktrees never receive | none: required for worktrees |
| `strings.overrides.json` | Copy corrections for the strings generator | none: required for `gen` strings |
| `parity-ignore.json` | Reviewed exceptions for the parity comparison | `defaults/parity-ignore.json` |
| `hooks/` | The project's hooks: sign-in, RN state and storage dumps ([hooks.md](hooks.md)) | written by `init`, for review |

`examples/myapp/.rn2native/` is a complete configuration.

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
  "ci": "local",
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
| `code_prefix` | The prefix of the code's shared names. Generated: `<prefix>Strings`, `<prefix>Color`, `<prefix>FontName`, `<prefix>Sizing` (Swift), `<prefix>Colors`, `<prefix>Fonts`, `<prefix>Sizing` and `<prefix>_strings.xml` (Android). The feature templates also use it for the project's own `<prefix>Clock` and `<prefix>TestSupport`. Default: `name` in PascalCase (`My App` → `MyApp`) |
| `ios.bundle_id` | The iOS app's bundle identifier: what is installed, launched and seeded on a simulator |
| `ios.project` | The Xcode project, relative to the project root |
| `ios.scheme` | The scheme that builds the app |
| `ios.product` | The built `.app`'s name; the scheme's by default |
| `android.application_id` | The Android app's application id |
| `android.namespace` | The root of the project's Kotlin packages (see below) |
| `android.app_package` | The `:app` module's package; the application id by default |

The Android packages hang off `android.namespace`:

- the shared modules are `<namespace>.core`, `<namespace>.designsystem` and `<namespace>.testing`;
- each feature module is `<namespace>.feature.<feature>`, for example `com.example.feature.timelineindex`;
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
| `rn_values` | A JSON file in the RN checkout holding the public values the RN app ships with, keyed like `injected`. Default: `rn_sources.config.file`. `rn2native config secrets` copies them into both places |

`rn_values` is only for values the RN app already commits and ships in every build, such as public
SDK keys and endpoints. Native must use the same ones. Set real secrets yourself, in the same two
places; with neither `rn_values` nor `rn_sources.config`, `rn2native config secrets` stops with
`BLOCKED rn-values-unset`.

## `ci`: where the checks run

The checks `.rn2native/checks.json` lists (`rn2native ci`) run in one of three places. Set it with
`rn2native ci setup --mode <mode>`, which writes the value here and the files the mode needs, for the
project to commit. `rn2native new` sets up the mode configured, `local` when unset.

| Mode | The checks run |
|---|---|
| `local` (default) | On the developer's Mac: the pre-push hook (`.githooks/pre-push`), and `rn2native pr open` before it pushes. No hosted runners, and no secrets on GitHub. |
| `github` | On GitHub Actions only: `.github/workflows/rn2native.yml` runs the pr tier on each pull request, on a macOS runner. The hook is turned off, and `pr open` pushes without running them. |
| `both` | The two. |

The workflow runs the rn2native version it was generated with, from npm, so rerun `ci setup` after
upgrading. It needs, as repository secrets on GitHub:

- each value `shared/config/production.json` injects, by its environment name (`APP_<KEY>`), which
  the workflow passes to Gradle and writes into `ios/Config/Secrets.xcconfig`;
- `RN2NATIVE_CHECKOUT_TOKEN`, a token that can read the RN app's repository, when `reference/rn`
  points at a private repository other than this one. Without it the workflow uses its own token.

`ci setup` lists what's missing in its `notes`. It removes a workflow only when it generated it.

## `data`: GraphQL, REST or both

How the app talks to its backend: what `rn2native gen` generates, the module features depend on, and
how traces name requests. See [data-layer.md](data-layer.md).

## `rn_storage`: the RN app's key-value store

MMKV or AsyncStorage, which instances, and where they live on each platform. It's detected from
the RN app when left out. See [storage.md](storage.md).

## `rn_sources`: where `rn2native gen` reads the RN app

`rn2native sync-reference` builds `shared/` (strings, design tokens, assets, config, constants and
test IDs) from the RN app pinned at `reference/rn`, without running any of its code. These keys say
where that app keeps each part. Paths are relative to the app's folder (`rn_app_dir`), and every
key is optional.

| Key | Meaning | Default |
|---|---|---|
| `source_dirs` | The app's own code. Strings are extracted from its `.ts`/`.tsx` files | `src` and `app`, those that exist |
| `strings.exclude` | Path prefixes left out of string extraction: data files, test IDs, the theme. Tests, `.d.ts` files and `__generated__/` are always left out | `<first source dir>/theme/` |
| `strings.locale` | An i18n library's base locale: a module (`export default { login: { title: "Log In" } }`, spread-in parts read too) or a JSON file. Its entries are the copy, keyed by their path (`login.title`), with <code>&#123;&#123;name}}</code> placeholders made positional (`{0}`, names in `args`). Its folder is left out of extraction, and literals that are its keys (`tx="login:title"`) aren't copy | none |
| `assets.dirs` | Folders searched for images, fonts, sounds and videos | the source dirs and `assets` |
| `assets.strip_prefixes` | Path prefixes dropped from an asset's key; the first that matches is used | `<dir>/components/`, `assets/fonts/`, `assets/images/`, `assets/` |
| `assets.native` | Files RN keeps in its native projects (a sound in the iOS project), each with an optional `same_as` copy that must be identical | none |
| `theme` | `dir`, and the constants holding `colors`, `fonts` and `sizing`: each an exported constant's name (`palette`) or a path into one (`theme.colors`), or `null` when the app has none. They're read from the source without running it (literals, nested objects, spreads, other constants, arithmetic, `Platform.select`'s Android branch); nested names are joined (`primary.500` → `primary500`), and a font role may be a text style with a `fontFamily` | `<first source dir>/theme`, `color`, `typography`, `sizing` |
| `constants` | Data RN keeps in code: `{ "module", "export", "out" }`. The export is written to `shared/constants/<out>` as JSON | none |
| `config` | The RN app's JSON config: `file`, and each key listed under `public` (copied into `shared/config`) or `injected` (a secret, see `secrets`) | none: an empty config |

```json
"rn_sources": {
  "source_dirs": ["src"],
  "strings": { "exclude": ["src/theme/", "src/constants/testIds", "src/data/"] },
  "assets": { "native": [{ "source": "ios/MyApp/tap.mp3", "same_as": "android/app/src/main/res/raw/tap.mp3" }] },
  "constants": [{ "module": "src/constants/tips.ts", "export": "tips", "out": "tips.json" }],
  "config": { "file": "src/config/config.json", "public": ["api_url"], "injected": ["payments_sdk_key"] }
}
```

`rn2native init` fills in `theme`, `assets`, `strings.exclude`, `strings.locale` and `config` from what it finds
([init.md](init.md)).

`gen` fails on a config key that is in neither list, so a key added to the RN app can't reach the
native apps until someone decides which it is.

The native apps bundle each constants file: iOS as `Content/constants_<out>`, Android as the asset
`constants/<out>`. Each file is `{ "format": "rn2native-constant/1", "source", "value" }`. The app
decodes `value` into its own types, and any correction to RN's data is the app's own code.

## The RN app

| Key | Meaning |
|---|---|
| `rn_checkout` | The React Native app's folder in a checkout of its repository, relative to the project root: where the RN reference builds are made |
| `rn_app_dir` | Optional. Where the app sits in its repository, for an app below the top (a monorepo, a starter kit): `reference/rn/<rn_app_dir>` is the app's folder, which `rn_sources`, the manifest's `rn_sources` and the generators read. `rn2native init` sets it |
| `launch` | `{ "signed-in": { "screen", "test_id" }, "signed-out": { … } }`: the screen each session opens on and the test ID that shows it loaded (`rn2native init` detects them) |
| `screen_test_id` | The pattern of a screen's root test ID, the screen's name as its group, e.g. `^([A-Za-z0-9]+)Screen$` |
| `rn_ios_scheme` | Optional. The RN app's Xcode scheme, workspace and app name; by default the name of the one `ios/*.xcworkspace` |
| `rn_build_env` | Optional. Environment variables for the RN reference builds, e.g. `{ "E2E": "1" }` for an app whose parity probe is built in on a flag |
| `redaction.public_values` | Optional, the owner's to set. Values that look like secrets but are public, such as a demo login the RN app ships in its open source. A password, token or key pattern that holds one of them isn't refused or redacted when rn2native sends a prompt, a diff or a plan to a model. The test account's values are never public |
| `rn_reference_devices` | The simulator (UDID) and emulator (AVD) the RN reference builds are captured on |

## `parity`: the probe

`parity.probe.rn` and `parity.probe.native` say where each app's E2E build keeps its probe
records: a store of the RN storage, or files in the sandbox. `parity.fixtures.keep_from_device`
maps the session keys a fixture holds placeholders for to those placeholders.
`parity.fixtures.baseline` names the fixture a flow without a `# fixture:` header starts from
(default `signed-in`, `shared/e2e/fixtures/signed-in.json`). See
[parity-probe.md](parity-probe.md).

The parity manifest (`docs/parity-manifest.yaml`) groups screens into areas, which name features
(`cart.detail`) and the slices deferred work waits for. A screen's area comes from its folders:
the group folder under its screens folder (`screens/cart-screens/cart-detail/` → `cart`), a
feature folder (`features/checkout/screens/…` → `checkout`), an Expo Router group (`app/(shop)/…`
→ `shop`), else the first word of its own folder or file. Two optional keys adjust it:

| Key | Meaning |
|---|---|
| `parity.areas` | Path prefixes mapped to areas, where the folders name one badly: `{ "src/screens/account-screens/": "profile" }`. The longest matching prefix wins |
| `parity.access` | What a manifest state's `access` may be: `levels` (the account's access levels), `level_field` (the access field holding the level, default `accessLevel`) and `flags` (per-product access fields, each true or false). Without it, any level and any map of a level and boolean flags is accepted |

## Agents and gates

| Key | Meaning |
|---|---|
| `agent_timeout_minutes` | Wall-clock limit for one agent run (default 90) |
| `agent_stall_minutes` | Stop a run whose transcript and command log stop changing for this long (default 45) |
| `no_progress_cycles` | Repair cycles in a row without fewer failures before the gate reports no progress (default 2) |
| `pr_wip_limit` | Other open feature PRs at which a new checkpoint stops `BLOCKED pr-wip-limit` (default 2) |
| `build_timeout_minutes` | Limit for one build (default 30) |
| `test_timeout_minutes` | Default 10. How long a feature's tests may run in a gate (`swift test`; on Android, added to `build_timeout_minutes`, since Gradle compiles them in the same run). Past it the gate fails with `test-timeout`: a test is hung or far too slow |
| `min_free_disk_gb` | `doctor` warns below this much free disk (default 20) |
