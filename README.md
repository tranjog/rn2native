<img src="assets/logo/banner.svg" alt="rn2native: React Native to SwiftUI and Jetpack Compose" width="560">

**Migrate a React Native or Expo app to native Swift (SwiftUI) and Kotlin (Jetpack Compose) with AI
agents, and check each screen against the original.**

Point rn2native at an RN app. It reads the source to work out what the app is and how it's built,
then sets up a native iOS and Android project beside it. Agents port the app one feature at a time,
in small checkpoints. Each checkpoint has to match the running RN app, on the same Maestro journey,
before it's committed.

> [!NOTE]
> **Status:** rn2native has ported one production app in full, and three screens of
> [Ignite](https://github.com/infinitered/ignite)'s open-source boilerplate end to end. Its
> analysis has been tried on six open-source apps of different shapes ([results](#results)).

## How it works

```mermaid
flowchart LR
    rn[RN app] --> init["init<br/>reads the source"]
    init --> shared["shared/<br/>copy, tokens, assets, test IDs"]
    shared --> new["new<br/>SwiftUI + Compose projects"]
    new --> run

    subgraph run ["rn2native run: each checkpoint"]
        direction LR
        plan --> tests["tests<br/>(locked)"] --> ref["RN reference<br/>capture"] --> port --> gates
        gates -- fail --> port
    end
    run --> pr[Pull request]
```

- **The RN app is the spec.** Its source is pinned as a submodule. Every plan line cites the RN code
  it describes, and every journey is compared against a capture of the RN app on a device.
- **Agents write; rn2native checks.** Agents plan, write the tests and port the code. rn2native locks
  the tests so the porting agent can't change them, then runs the gates: integrity, unit tests, the
  Maestro journey (screens, state, network, storage), a visual comparison and code review.
- **You decide only what needs you.** Bug-for-bug or fix it? Each RN bug the planner finds becomes a
  decision for you to approve. A panel of agents settles the routine escalations and lists its
  choices in the PR. You merge.
- **Any agent, any harness.** rn2native calls no model and prefers no vendor. Every step is a plain
  skill file that Claude Code, Codex, OpenCode, Grok or pi runs, or any other CLI that takes
  a prompt. Mix them: one agent ports, another reviews. Roles ask for a model tier, not a version,
  so nothing goes stale when models change ([agents](docs/agents.md)).
- **Any app.** Expo or bare, monorepo or not, React Navigation or Expo Router, GraphQL or REST, MMKV
  or AsyncStorage: rn2native detects what the app uses instead of assuming it. What it can't settle
  from the source, it asks.

The result is native all the way: SwiftUI and Compose screens, with UIKit or an Android View
wrapped once in the design system where they can't match the RN app. No React Native, Kotlin
Multiplatform or shared UI layer is left behind.

## Get started

You need a Mac with Node 24+, Xcode, the Android SDK and [Maestro](https://maestro.dev), and at
least one agent CLI you're signed in to. `rn2native doctor` says what's missing.

```sh
npm install -g rn2native
```

Then pick how you'd like to set up a port. All three end in the same project.

### Guided setup (recommended)

In an empty folder for the native app:

```sh
rn2native start
```

It walks you through setup in the terminal, asking only what it can't work out itself: where the RN
app is, anything the analysis couldn't settle, where checks should run, and which of your installed
agents ports and which reviews. Then it runs each step
and ends with the first feature to port. Stop at any point and run it again: finished steps are
skipped.

### Or ask your agent

Open your agent (Claude Code, Codex, OpenCode, Grok or any other) in an empty folder and
tell it:

> Set up an rn2native port of my React Native app: install it with `npm install -g rn2native`, then
> run `rn2native start` and follow what it says.

Outside a terminal, `start` returns its questions as JSON, with a short guide for the agent. The
agent asks you each one and runs `start` again with your answers. The agent you asked is offered as
the one that ports.

### Or step by step

The same steps by hand, for scripts or full control:

```sh
git init
rn2native init --rn ../my-rn-app          # analyze the app, write .rn2native/config.json
git submodule update --init reference/rn  # the pinned RN source
rn2native sync-reference                  # shared/: copy, tokens, assets, config, test IDs
rn2native ci setup --mode local           # where checks run: local, github or both
rn2native new                             # ios/ and android/, opening on the RN launch screen
rn2native manifest draft --write          # the features to port, one per RN screen
```

Without a `.rn2native/agents.json`, each run uses the agent CLI you start it from. To choose per
step, write one ([agents](docs/agents.md)).

### Port a feature

```sh
rn2native run <feature>                   # from plan to pull request, with agents
```

`rn2native status <feature>` shows where a feature stands, and `rn2native --help` lists every
command. Each command prints one JSON result, so agents and scripts can read it.

## Results

**Ported end to end.** Ignite's Login (7 checkpoints), Welcome (6) and podcast list (10) went from
plan to merged PR with `rn2native run`, on both platforms. The owner approved six bug decisions
(one: the RN feed shows `&amp;` literally, and the port decodes it), pushed two small fixes and merged.
Problems found after merging went into an issue, and `rn2native pr feedback --issue` turned it into
a follow-up PR. Every problem the trial exposed became a fix in rn2native.

**Analysis on open-source apps.** `rn2native init` read each app from a shallow clone, without
installing or running it:

| App | Shape | Found on its own | Left to ask |
|---|---|---|---|
| [Ignite](https://github.com/infinitered/ignite) | Expo, app in a subfolder | 7 routes and both launch screens; MMKV, theme, i18next | nothing |
| [Obytes starter](https://github.com/obytes/react-native-template-obytes) | Expo, per-environment ids | Expo Router, 8 routes; Zustand, TanStack Query, axios | launch test IDs |
| [Bluesky](https://github.com/bluesky-social/social-app) | Expo, web and native roots | 26 native routes, a sign-in gate; TanStack Query, Lingui | one test ID |
| [Mattermost](https://github.com/mattermost/mattermost-mobile) | Expo prebuild | Expo Router, 127 routes; react-intl, 64 locales | test ID, theme |
| [New Expensify](https://github.com/Expensify/App) | Expo prebuild, custom configurations | 163 routes, one root per session; its REST sign-in | one test ID |
| [Happier](https://github.com/happier-dev/happier) | Expo in a monorepo | Expo Router, 178 routes; REST sign-in and its session keys | one test ID |

Each run took from under a second to 30 seconds. The questions are the kind you answer once in
the config, mostly a launch test ID the RN screen doesn't render.

## FAQ

### How do I convert a React Native app to SwiftUI and Jetpack Compose?

Run `rn2native start` in an empty folder and point it at the RN app ([get started](#get-started)).
It analyzes the source, creates an iOS and an Android project, and lists the features to port. Then
`rn2native run <feature>` takes one feature at a time from plan to pull request.

### Does it work with Expo?

Yes. It reads Expo and bare React Native apps, with Expo Router or React Navigation. The
[results](#results) list the Expo apps its analysis has been tried on.

### Is it an automatic code converter?

No. A converter translates source files one by one. With rn2native, AI agents write the Swift and
Kotlin, and each checkpoint is compared with the running RN app before it's committed. You approve
the bug decisions and merge the pull requests.

### How is it different from asking a coding agent to rewrite the app?

It uses your coding agent, and adds what a prompt alone doesn't: a plan that cites the RN code,
tests the porting agent can't change, and gates that compare screens, state, network requests and
stored data with the RN app.

### Can I migrate one screen at a time?

Yes, the port goes feature by feature, and a feature is usually one screen. The native app is a
separate project beside the RN app; rn2native doesn't embed native screens in the RN app.

### Does the migrated app still need React Native?

No. The result is a SwiftUI app and a Compose app, with no React Native or shared UI layer.

### Which AI agents does it work with?

Claude Code, Codex, OpenCode, Grok, pi, or any other CLI that takes a prompt ([agents](docs/agents.md)).

## Documentation

| Read | For |
|---|---|
| [Concepts](docs/concepts.md) | How a port runs: features, checkpoints, gates, decisions, the panel |
| [init](docs/init.md) | What the analysis finds, and the hooks and RN probe it writes |
| [Configuration](docs/configuration.md) | `.rn2native/`: the app's ids, secrets, data layer, where checks run |
| [Agents](docs/agents.md) | Which agent runs each step, at which model tier; adding any other agent CLI |
| [Hooks](docs/hooks.md), [probe](docs/parity-probe.md), [storage](docs/storage.md), [data layer](docs/data-layer.md) | The app-specific pieces |
| [Tooling contract](docs/tooling-contract.md) | Every command, its options and its results |
| [Parity evaluation](docs/parity-evaluation.md) | The design behind the gates |
| [Architecture](docs/architecture.md) | How rn2native's own code is organized, for contributors |

## Contributing

To run rn2native from source, clone it and put its `bin/` first on your `PATH`:

```sh
git clone https://github.com/tranjog/rn2native.git
npm ci --prefix rn2native
export PATH="$PWD/rn2native/bin:$PATH"
```

Start with [AGENTS.md](https://github.com/tranjog/rn2native/blob/main/AGENTS.md) and [docs/architecture.md](docs/architecture.md). The tests run
with `npm test`, against synthetic projects and RN apps in `test/`.

## License

[MIT](https://github.com/tranjog/rn2native/blob/main/LICENSE). That covers the code rn2native copies into your project too (the native skeleton,
the feature templates, the hooks and the probe), so your app can use, change and ship it, closed
source included.
