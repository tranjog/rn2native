---
name: port-device
description: Prepare, run and recover iOS simulators and Android emulators through the project CLI. Use to boot a device, build, install, seed, launch, run Maestro flows, capture state, or handle device and infrastructure failures.
---
Always pass an explicit device ID. Use only `rn2native`.

## Run

1. `rn2native device list --platform <platform>`
2. `rn2native device prepare --platform <platform> --device <id>`
3. `rn2native app build --platform <platform> --app native --variant e2e`
4. `rn2native app install --device <id> --app native --transition <fresh|over-top>`
5. `rn2native app sign-in --device <id>` when the flow starts signed in and the device has no session
6. `rn2native app seed --device <id> --fixture <name> --merge`
7. `rn2native app launch --device <id>`
8. `rn2native flow run <flow> --device <id> --app <rn|native>`
9. `rn2native device release --device <id>`

Use `--transition over-top` for upgrade continuity. Use `fresh` only when the task states it.

`app sign-in` returns `BLOCKED no-test-account` when the account isn't configured; stop and report it. Never sign in any other account.

For `--app rn`, steps 3 and 4 are `rn2native app build --platform <p> --app rn --variant e2e` and `rn2native app install --device <id> --app rn --transition fresh`: `rn2native` builds the RN reference from its checkout, or reuses that checkout's current build. A device holding an app `rn2native` didn't install needs `--replace`, only when the task says so. Use the device the task names for it, or the platform's `rn_reference_devices` entry in `.rn2native/config.json`.

To inspect: `rn2native device hierarchy --device <id>`, `rn2native device screenshot --device <id> --name <name>`, `rn2native device logs --device <id> --since <iso>`, `rn2native probe pull --device <id> --app <rn|native>`.

## Failures

| `failures[].id` | Action |
|---|---|
| `device-not-found` | Rerun list; use an `available` device |
| `device-locked` | Use another `available` device. If none, escalate `infra` |
| `boot-timeout`, `driver-failed` | Run `rn2native device doctor --platform <platform> --device <id>`; retry once |
| `install-failed`, `seed-failed`, `probe-empty` | Retry once; then escalate `infra` |
| `build-failed` with status `INFRA` | Run `rn2native doctor`; escalate `infra` |
| `build-failed` with status `FAIL` | Return it as a code failure |
| `flow-failed`, `launch-failed` | Save the hierarchy and logs; return it as an app failure |
| `unknown-flow` | Check the flow id or path; flows are in `shared/e2e/flows/` and `shared/e2e/checkpoints/` |
| `app-unbuilt` | Run the `app build` it names (native, or RN on Android), then install again. For RN on iOS, stop and report it |
| `rn-checkout-missing`, `rn-checkout-mismatch`, `rn-checkout-dirty` | Stop and report it: the RN checkout is the owner's |
| `app-mismatch` | Install the app the task needs with `app install`, then rerun |
| `unknown-app` | The device holds an app `rn2native` didn't install, possibly the RN reference build. Use another device; never pass `--replace` unless the task says so |
| `lock-not-held` | The lock belongs to another run; leave it |

Escalate with `rn2native escalate <run_id> --reason infra --note "<one line, at most 300 characters>"`, using the calling workflow's `run_id`, then stop. Do not uninstall or clear app data to recover.
