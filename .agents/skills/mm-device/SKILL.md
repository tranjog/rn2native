---
name: mm-device
description: Prepare, run and recover iOS simulators and Android emulators through the project CLI. Use to boot a device, build, install, seed, launch, run Maestro flows, capture state, or handle device and infrastructure failures.
---
Always pass an explicit device ID. Use only `tooling/mm`.

## Run

1. `tooling/mm device list --platform <platform>`
2. `tooling/mm device prepare --platform <platform> --device <id>`
3. `tooling/mm app build --platform <platform> --app native --variant e2e`
4. `tooling/mm app install --device <id> --app native --transition <fresh|over-top>`
5. `tooling/mm app sign-in --device <id>` when the flow starts signed in and the device has no session
6. `tooling/mm app seed --device <id> --fixture <name> --merge`
7. `tooling/mm app launch --device <id>`
8. `tooling/mm flow run <flow> --device <id> --app <rn|native>`
9. `tooling/mm device release --device <id>`

Use `--transition over-top` for upgrade continuity. Use `fresh` only when the task states it.

`app sign-in` returns `BLOCKED no-test-account` when the account isn't configured; stop and report it. Never sign in any other account.

For `--app rn`, steps 3 and 4 are `tooling/mm app build --platform <p> --app rn --variant e2e` and `tooling/mm app install --device <id> --app rn --transition fresh`: `mm` builds the RN reference from its checkout, or reuses that checkout's current build. A device holding an app `mm` didn't install needs `--replace`, only when the task says so. Use the device the task names for it, or the platform's `rn_reference_devices` entry in `tooling/mm.json`.

To inspect: `tooling/mm device hierarchy --device <id>`, `tooling/mm device screenshot --device <id> --name <name>`, `tooling/mm device logs --device <id> --since <iso>`, `tooling/mm probe pull --device <id> --app <rn|native>`.

## Failures

| `failures[].id` | Action |
|---|---|
| `device-not-found` | Rerun list; use an `available` device |
| `device-locked` | Use another `available` device. If none, escalate `infra` |
| `boot-timeout`, `driver-failed` | Run `tooling/mm device doctor --platform <platform> --device <id>`; retry once |
| `install-failed`, `seed-failed`, `probe-empty` | Retry once; then escalate `infra` |
| `build-failed` with status `INFRA` | Run `tooling/mm doctor`; escalate `infra` |
| `build-failed` with status `FAIL` | Return it as a code failure |
| `flow-failed`, `launch-failed` | Save the hierarchy and logs; return it as an app failure |
| `unknown-flow` | Check the flow id or path; flows are in `shared/e2e/flows/` and `shared/e2e/checkpoints/` |
| `app-unbuilt` | Run the `app build` it names (native, or RN on Android), then install again. For RN on iOS, stop and report it |
| `rn-checkout-missing`, `rn-checkout-mismatch`, `rn-checkout-dirty` | Stop and report it: the RN checkout is the owner's |
| `app-mismatch` | Install the app the task needs with `app install`, then rerun |
| `unknown-app` | The device holds an app `mm` didn't install, possibly the RN reference build. Use another device; never pass `--replace` unless the task says so |
| `lock-not-held` | The lock belongs to another run; leave it |

Escalate with `tooling/mm escalate <run_id> --reason infra --note "<one line, at most 300 characters>"`, using the calling workflow's `run_id`, then stop. Do not uninstall or clear app data to recover.
