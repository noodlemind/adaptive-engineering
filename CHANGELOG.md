# Changelog

All notable changes to Adaptive Engineering (`@clype/ae`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0](https://github.com/noodlemind/adaptive-engineering/compare/v1.1.0...v1.2.0) (2026-12-31)


### Features

* **ae:** guide delivery and verify outcomes across matched trials ([#149](https://github.com/noodlemind/adaptive-engineering/issues/149)) ([a2862e5](https://github.com/noodlemind/adaptive-engineering/commit/a2862e5cd7b520f8a58dcac5f2eff076c1b42247))


### Bug Fixes

* **ae:** close remaining host, inventory, and review-tour P1s ([#148](https://github.com/noodlemind/adaptive-engineering/issues/148)) ([88c7cb3](https://github.com/noodlemind/adaptive-engineering/commit/88c7cb35200f8ce3b5ff24411e9ffab00be56375))
* **ae:** enforce plan scope and protect local learning during verification and recovery ([#147](https://github.com/noodlemind/adaptive-engineering/issues/147)) ([8f33cb2](https://github.com/noodlemind/adaptive-engineering/commit/8f33cb2e22399430233513628ffaa52722ac6a2a))
* **ae:** keep review findings separate from permission to fix them ([#151](https://github.com/noodlemind/adaptive-engineering/issues/151)) ([25fe190](https://github.com/noodlemind/adaptive-engineering/commit/25fe190b15c0c7f40f795cd5f2504b950dcb034e))
* Prevent delivery locks from getting stuck on long Windows paths, preserve concurrent learning updates, and reject reviews that follow redirected plan files ([#150](https://github.com/noodlemind/adaptive-engineering/pull/150)).

## [1.1.0](https://github.com/noodlemind/adaptive-engineering/compare/v1.0.1...v1.1.0) (2026-12-16)


### Features

* **ae:** support global ae.home config, symlinked ancestors, and global-option help ([#145](https://github.com/noodlemind/adaptive-engineering/issues/145)) ([2366e3b](https://github.com/noodlemind/adaptive-engineering/commit/2366e3b075e4fd91157ab894f7bfd4ef323a9a5d))

## [1.0.1](https://github.com/noodlemind/adaptive-engineering/compare/v1.0.0...v1.0.1) (2026-12-16)


### Bug Fixes

* **ae:** handle user-home cwd, leading global options, and copilot-home migration ([#142](https://github.com/noodlemind/adaptive-engineering/issues/142)) ([5d2b3b7](https://github.com/noodlemind/adaptive-engineering/commit/5d2b3b77a211187ecd277195a6b3e70a0a94b981))

## [1.0.0] - 2026-12-10

### Added

- Publishable host-neutral CLI package **`@clype/ae`** (MIT license) exposing the `ae` command with bundled runtime dependencies (`yaml` and vendored Tree-sitter WASM grammars).
- Dynamic host projection and lifecycle hooks (`ae host setup|status|remove|export`, `ae mcp serve`) for Claude Code, Codex, Cursor, terminal workflows, and legacy Copilot targets.
- Optional Blink v0.11.0 CLI & `--batch` storage (`blink.home`, `project/<repo-id>`, `ae/integrations`) keeping clean Markdown files outside product repositories.
- Zero-secret API integration (`ae api` CLI, `api-integration` skill, and read-only `api-integrator` agent).
- Seven-layer Software Factory Verification Ladder, architectural import boundaries (`.ae-project/boundaries.yaml`, `ae graph audit`), and seeded property/fuzz tests.
- Layer-4 formal verification (`ae formal detect|status|audit|statechart` and `proof: formal` with anti-cheat and `sync_commit..HEAD` drift detection).
- Conversational `/onboard-repo` skill and delta-aware Repository Knowledge Base (`ae kb status|delta|show|sync` + `ae orient` `repoDelta`).
