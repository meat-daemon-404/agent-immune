# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [GalGame?](https://meat-daemon-404.github.io/agent-immune/)

> **Self-Evolving Pitfall Immunity & Pre-Flight Blast-Radius Guard for Coding Agents** — Capture every `failed → fixed` tool execution episode, distil it into a reusable **antibody** stored in local `SQLite + FTS5`, enforce deterministic 0–100 blast-radius pre-flight guards (`immune guard`), compile git-committable `.immune/vaccine.lock.json` DNA lockfiles (`immune vaccinate`), and federate cross-project swarm memory (`immune federate`).

## Host integration examples

Use `immune connect --help` to list supported hosts. Each `connect` command below changes the selected host's configuration. Run only the one you need.

| Platform | Integration | Command or plugin entry |
| :--- | :--- | :--- |
| Claude Code | Hooks | `immune connect claude-code` |
| Codex CLI | Hooks | `immune connect codex` |
| Cursor | Hooks + MCP | `immune connect cursor` |
| Gemini CLI | Hooks | `immune connect gemini-cli` |
| Windsurf | MCP | `immune connect windsurf` |
| ZCode | Plugin | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | Cordis | [DSH README](dsh-immune-system/README.md) |

## What's New in v3.0.0

1. **Deterministic Pre-Flight Guard & Auto-Rewrite (`core/guard.ts` · `immune guard`)**
   - Intercepts destructive shell and tool invocations **before** execution using 7 built-in policy signatures (`BUILTIN_GUARD_POLICIES`, e.g., `rm -rf /`, `git push --force` to main/master, `DROP TABLE` without backup, recursive `chmod 777`, hardcoded secret commits) plus dynamic workspace antibodies (`confidence >= 0.72`).
   - Computes a **0–100 Blast-Radius Risk Score** (`allow` / `warn` / `rewrite` / `block`) and automatically suggests or applies safe rewrites (e.g., `git push --force` → `git push --force-with-lease`).
2. **Project DNA Lockfile (`core/vaccine.ts` · `immune vaccinate`)**
   - Compiles top project-verified antibodies into a deterministic, SHA-256 checksummed `.immune/vaccine.lock.json` file that commits cleanly to Git.
   - Any teammate or CI agent running `immune vaccinate --apply` inherits project pitfall immunity on turn 1 with zero cold-start mistakes.
3. **Cross-Agent Swarm Federation (`core/federate.ts` · `immune federate`)**
   - Aggregates and deduplicates `SQLite + FTS5` immune stores across all 7 local agent harnesses using confidence-weighted Bayesian consensus (`federateSwarmRules`) and exports a dark-mode topology dashboard (`renderFederationSvg`).

## Quick Start

Use Node.js 22.19+ on the 22.x line or Node.js 24 and above. Inspect the CLI before changing any host settings.

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
immune guard --help
immune vaccinate --help
immune federate --help
```

## Architecture & Repository Layout

```text
agent-immune/
├── core/                 # Shared rules, retrieval, and SQLite store
├── dsh/src/index.ts      # DSH / Cordis plugin
├── zcode/src/cli.ts      # CLI router
├── zcode/src/mcp-server.ts
├── dsh-immune-system/    # Plugin packaging and compiled dist/
└── test/                 # Node.js test runner suites
```

## Verification

```bash
npm ci
npm run build     # Type-check and compile to dsh-immune-system/dist/
npm run check     # Verify version manifests and distribution integrity
npm test          # Run test/*.test.mjs with the Node.js test runner
```

## License

Released under the [MIT License](LICENSE).
