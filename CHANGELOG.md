# Changelog

All notable changes to Adaptive Engineering (`@clype/ae`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-10

### Added

- Publishable host-neutral CLI package **`@clype/ae`** (MIT license) exposing the `ae` command with bundled runtime dependencies (`yaml` and vendored Tree-sitter WASM grammars).
- Dynamic host projection and lifecycle hooks (`ae host setup|status|remove|export`, `ae mcp serve`) for Claude Code, Codex, Cursor, terminal workflows, and legacy Copilot targets.
- Optional Blink v0.11.0 CLI & `--batch` storage (`blink.home`, `project/<repo-id>`, `ae/integrations`) keeping clean Markdown files outside product repositories.
- Zero-secret API integration (`ae api` CLI, `api-integration` skill, and read-only `api-integrator` agent).
- Seven-layer Software Factory Verification Ladder, architectural import boundaries (`.ae-project/boundaries.yaml`, `ae graph audit`), and seeded property/fuzz tests.
- Layer-4 formal verification (`ae formal detect|status|audit|statechart` and `proof: formal` with anti-cheat and `sync_commit..HEAD` drift detection).
- Conversational `/onboard-repo` skill and delta-aware Repository Knowledge Base (`ae kb status|delta|show|sync` + `ae orient` `repoDelta`).
