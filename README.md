<img src="assets/logo/rn2native-rounded.svg" alt="rn2native logo" width="112">

# rn2native

Ports a React Native app to native SwiftUI (iOS) and Jetpack Compose (Android) with AI agents,
feature by feature and checkpoint by checkpoint. Every checkpoint is gated on parity with the
running RN app: locked tests, Maestro journeys compared against RN captures, visual and review gates.

The native targets are SwiftUI and Jetpack Compose only: no UIKit or Android View screens, no
Kotlin Multiplatform, Flutter or shared native UI. Where SwiftUI or Compose can't match the RN app,
the design system wraps UIKit or an Android View once, and features use that.

> **Status:** `rn2native init` reads React Native apps of many shapes (see
> [Tried on open-source apps](#tried-on-open-source-apps)). Full ports, through every checkpoint,
> have been run on one production app and on three screens of an open-source app
> ([Ported end to end](#ported-end-to-end)).

## Install

```sh
npx rn2native doctor            # or: npm install -g rn2native
```

To work on rn2native itself, run it from a clone instead:

```sh
git clone git@github.com:tranjog/rn2native.git
npm ci --prefix rn2native
export PATH="$PWD/rn2native/bin:$PATH"   # or: (cd rn2native && npm link)
```

Requires Node 24+. Device and build commands also need Xcode, the Android SDK and Maestro
(`rn2native doctor` says what's missing).

## Use

Start by pointing rn2native at the RN app. From the native project's directory (an empty git
repository is fine):

```sh
rn2native init --rn ../my-rn-app
```

It reads the app's source and works out its ids, project kind, libraries and stack, then writes
`.rn2native/config.json` and `.rn2native/analysis.json`. Whatever it can't settle from the source,
it asks ([docs/init.md](docs/init.md)). It also pins the app's current commit at `reference/rn`, the
reference the port is compared against. Then check it out and generate `shared/` from it: the
copy, design tokens, assets, config and test IDs both native apps use.

```sh
git submodule update --init reference/rn
rn2native sync-reference
```

Then make the native projects and a first parity manifest, one feature per RN screen:

```sh
rn2native new                       # ios/ and android/, each opening on the RN app's launch screen
rn2native manifest draft --write    # docs/parity-manifest.yaml
rn2native scaffold apply feature <feature> --platform both
```

Run `rn2native` from anywhere inside the native project. The project is the nearest directory with
a `.rn2native/` folder, up to the git top level (else the top level itself), so a feature worktree
is its own project.

```sh
rn2native --help                    # every command, from docs/TOOLING_CONTRACT.md
rn2native status <feature>          # where a feature stands and the next step
rn2native run <feature>             # plan, test, port and gate a feature with agents
rn2native gen | lint | manifest     # helpers: code generation, lint, the parity manifest
```

`rn2native run` goes from a feature's plan to its pull request on its own: agents write the plan, the
tests and the code, and rn2native gates each checkpoint against the RN app. It stops for the owner
only where the owner decides: approving bug decisions (`rn2native decision approve`, from a terminal),
an escalation no panel of agents can settle, and merging. [docs/concepts.md](docs/concepts.md)
explains the steps, gates, decisions and panels.

## Ported end to end

Three screens of [Ignite](https://github.com/infinitered/ignite)'s boilerplate were ported with
`rn2native run`, each to SwiftUI and Compose: Login (7 checkpoints), Welcome (6), and the podcast list
(10). Each checkpoint passed every gate on both platforms, and `rn2native pr open` opened each
feature's PR in a private trial repository.

- **What the owner did:** approved six bug decisions (among them, the podcast feed's titles show
  `&amp;` literally on RN, and the port decodes them), pushed two fixes the runs needed on the
  project's `main` (a hook and a plan citation), and merged the PRs.
- **What the panel settled:** the escalations a choice could settle, such as locked tests a port
  showed to be wrong, each listed in the PR for the owner to confirm.
- **A follow-up:** two problems found after the podcast list merged went in an issue, and
  `rn2native pr feedback --issue` with `rn2native run` turned it into a follow-up PR.
- **What it changed in rn2native:** each problem the trial hit became a fix, among them a local
  sign-in hook for apps without a sign-in server, React Navigation's saved state left out of the
  stored-data comparison, a hold on features that would duplicate another's shared code, and
  [platform notes](skills/port-implement/platform-notes.md) for the port agents.

The RN app itself needed one change, made in its E2E build only: the RN probe `init` writes, wired in
where the `PROBE.md` beside it says ([docs/init.md](docs/init.md#hooks-and-the-rn-probe)).

## Tried on open-source apps

`rn2native init --rn <app>` was run on six open-source apps of different shapes, on a shallow clone of each,
without installing or running anything from them. The table shows what init found on its own; "asks" lists
the questions it left for the project to answer. These are init's analysis results, not finished native ports.

| App (commit) | Shape | Identity found | Navigation and launch screens | Stack found | Asks | Time |
|---|---|---|---|---|---|---|
| [Ignite](https://github.com/infinitered/ignite) boilerplate (`9433d3e`) | Expo, app in a subfolder | HelloWorld, `com.helloworld` | React Navigation, 7 routes; signed in `Welcome`, signed out `Login`, both with test IDs | MMKV; theme colors and spacing; i18next | nothing | 0.6 s |
| [Obytes starter](https://github.com/obytes/react-native-template-obytes) (`fd9b358`) | Expo, `app.config.ts` with per-environment ids | ObytesApp, `com.obytes` (the production entry) | Expo Router, 8 routes; signed in `(app)/index`, signed out `login` (a `<Redirect>`) | Zustand, TanStack Query, axios, MMKV; CommonJS colors | both launch test IDs (the screens have none) | 0.4 s |
| [Bluesky](https://github.com/bluesky-social/social-app) (`946700f`) | Expo, web and native roots | Bluesky, `xyz.blueskyweb.app` | React Navigation, 26 routes, the native root of several; signed in `Home`, signed out `LoggedOut` (a gate in the navigator) | TanStack Query, fetch, MMKV; Lingui catalogs | the signed-in test ID (Home switches implementations) | 7 s |
| [Mattermost](https://github.com/mattermost/mattermost-mobile) (`0c1c7f3`) | Expo prebuild, routes in `ExpoRoot`'s `require.context` | Mattermost, `com.mattermost.rnbeta` | Expo Router, 127 routes; signed in `(authenticated)/(home)/index`, signed out `(unauthenticated)/server` (`server.screen`) | fetch; react-intl, 64 locale files | the signed-in test ID; the theme (kept outside a theme folder) | 5 s |
| [New Expensify](https://github.com/Expensify/App) (`63393cd`) | Expo prebuild, Xcode `ReleaseProduction` configurations | New Expensify, `com.chat.expensify.chat` / `com.expensify.chat` | React Navigation, 163 routes, one root per session; signed out shows `SignInPageWrapper` | REST sign-in `POST /login`; theme colors, fonts and spacing | the signed-in test ID | 30 s |
| [Happier](https://github.com/happier-dev/happier) (`127a5ce`) | Expo in a monorepo, ids from helper functions, routes under `sources/app` | Happier, `dev.happier.app` | Expo Router, 178 routes; signed in `(app)/index`, signed out `NotAuthenticated` (a gate in the index route) | Zustand, MMKV; REST sign-in `POST /v1/auth/mtls` with its session keys | the signed-in test ID | 18 s |

Each question is the kind a person answers once in `.rn2native/config.json`: most are launch test IDs, where
the screen renders no `testID` to wait on. Runs that found something wrong (a development bundle id, a test
helper taken for the app's sign-in, a web-only navigator) became fixes in the analysis, each covered by a test
in `src/analyze/generic.test.ts`.

## Project configuration (`.rn2native/`)

| File | What it holds | Default |
|---|---|---|
| `config.json` | The app's ids and packages, secret names, data layer (GraphQL, REST or both: [docs/data-layer.md](docs/data-layer.md)), the RN checkout, reference devices, timeouts and the WIP limit: [docs/configuration.md](docs/configuration.md) | none: required |
| `agents.json` | Which agent CLI (Claude Code, Codex, pi/OpenRouter or any other), model and tool set runs each role: [docs/agents.md](docs/agents.md) | `defaults/agents.json` (Claude Code) |
| `checks.json` | The local checks `rn2native ci` and the pre-push hook run | `defaults/checks.json` (for the layout `rn2native new` writes) |
| `visual.json` | Visual gate masks and allowlist | `defaults/visual.json` |
| `agent-excludes` | RN paths agent worktrees never receive | none: required for worktrees |
| `strings.overrides.json` | Copy corrections for the strings generator | none: required for `gen` strings |
| `parity-ignore.json` | Reviewed exceptions for the parity comparison | `defaults/parity-ignore.json` |

`examples/myapp/.rn2native/` is a complete configuration. `project-kit/` holds the pre-push hook
and PR template `rn2native new` and `rn2native ci setup` copy in. The checks run on the developer's
Mac, on GitHub Actions or both: see [configuration.md](docs/configuration.md#ci-where-the-checks-run).

## Layout

| Path | What lives there |
|---|---|
| `bin/rn2native` | The entry point |
| `libexec/` | Helpers it dispatches to (`gen`, `lint`, `manifest`, `parity`, `scaffold`, `sync-reference`, `user-token`) |
| `src/cli/` | Commands (one rn2native-result/1 object per run) |
| `src/parity/` | Maestro runner, RN/native state and screen comparison, the parity manifest |
| `src/storage/` | The RN app's MMKV or AsyncStorage store on a device: read, written and detected without the app ([docs/storage.md](docs/storage.md)) |
| `src/generators/` | `shared/` → Swift and Kotlin (strings, tokens, assets, config, GraphQL) |
| `src/scaffolder/`, `templates/` | Feature module scaffolding |
| `skeleton/` | The native projects `rn2native new` starts from |
| `src/linters/` | swift-format, SwiftLint, ktlint, Konsist, Android Lint, Periphery |
| `skills/` | The agent workflows (`SKILL.md`), started by `rn2native agent run` |
| `docs/` | [Concepts](docs/concepts.md), the [tooling contract](docs/TOOLING_CONTRACT.md), [configuration](docs/configuration.md), [agents](docs/agents.md), [hooks](docs/hooks.md), [init](docs/init.md) and the parity evaluation design |
| `test/fixture-project/` | A synthetic project the tests run against |

## Develop

```sh
npm test
```
