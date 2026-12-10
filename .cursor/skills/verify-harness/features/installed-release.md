# Installed release

The packed checkout must install into a matching CLI, hooks, schemas, and corpus. Its hydrated runtime must complete an ordinary planning, review, verification, learning, and completion lifecycle.

## Sub-features

- `release-fresh` installs the locally built archive into isolated homes and checks its version and schema 4.
- `release-corpus` checks that the hydrated skills, agents and instructions match the source corpus counts, with four public skills, one public agent, and relocatable hooks.
- `release-complete` produces current evidence version 7 and a completed plan through the installed runtime.

## How to get to it (user POV)

- Bind `verify-installed-release` as a required behavior check in the accepted release plan, then run `ae verify --plan <plan> --json`.
- Run `ae checks run verify-installed-release --json` for a focused drive before full plan verification.
- Read the captured `installed-release.json` and its referenced `build/` and `drive/` files after the disposable homes are removed.

## Driving it with prove-installed-release.mjs

Preconditions:

- Doctor exited `0`; Node, npm, and Git are available.
- The source package is version 0.11.0 or later, with its bundled dependencies present for an offline local installation.
- The checkout's check configuration is trusted. The verification controller creates `HARNESS_CHECK_ARTIFACT_DIR`.

- **Drive.** Run `node packages/ae/bin/ae.mjs checks run verify-installed-release --json` from the checkout. Require exit `0`, check status `passed`, and the captured `installed-release.json` artifact.
- **Installation.** Read that artifact. `freshInstall.matchedPackage` and `freshInstall.schema4` are `true`; the package and installed versions match the source version.
- **Completion.** Read `drive/completed-plan.hplan` and `drive/final-evidence.json`. The plan is `done` and evidence version is `7`.
- **Cleanup.** Read `cleanedTemporaryRoot`. It is `true`; the captured archive and receipts remain available.

## Gotchas

- The receipt reports a dirty checkout honestly. Commit the final release and rerun the drive when a clean source SHA is required.
- This scripted acceptance checks installed behavior. It does not establish native editor activation or model quality; those require separate evidence.
- Do not invoke the helper directly without its controller-owned artifact directory. It intentionally refuses missing setup.
- The helper removes only its temporary installation and workspaces. Keep the controller-owned archive and receipt directory for review.
