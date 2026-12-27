# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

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

## What's New in v4.2.0

1. **First-Principles Hygiene Self-Heal & Anti-Rot Ranking (`core/hygiene.ts`, `core/store/open.ts`, `core/store/rerank.ts`)**
   - Decoupled one-shot `repairLibraryHygiene()` and `cjk_bigrams` backfill from `PRAGMA user_version` via `meta.hygiene_policy_version` (`v2`), so existing v4 databases automatically quarantine conversational chat dumps and self-referential plugin trace noise once on open.
   - Added Wilson-score reliability weighting (`wilsonLowerBound`, `effectiveReliabilityFactor`) in `rerank()` so high-hit noisy or ignored rules can no longer stay permanently pinned above clean rules.
   - Verified on local production libraries (`node scripts/bench-real-corpus.mjs`): cross-host injection SNR rose from **34.2% to 100.0%** after healing.
2. **O(log N) Indexing & 87× Faster 10k-Rule Recall (`core/store/antibodies.ts`, `core/store/schema.ts`)**
   - Replaced 8 full-table `LIKE '%token%'` scans in `findMergeCandidates()` with `antibodies_fts MATCH`, added additive `cjk_bigrams(gram, rule_id, in_trigger)` B-tree lookup with high-DF stop-gram filtering (`df <= 300`), and introduced monotonic `meta.rules_epoch`.
   - Real `scripts/bench-scale.mjs` results at **10,000 rules**: indexing dropped `30,707 ms → 4,041 ms` (**7.6×**, constant `0.40 ms/rule`), query `p50` dropped `22.67 ms → 0.26 ms` (**87.2×**), and `p95` dropped `31.23 ms → 0.50 ms` (**62.5×**).
3. **Unified Live Pre-Flight Guard (12 Policies) & MCP v4 (`core/guard.ts`, `core/runtime.ts`, `zcode/src/mcp-server.ts`)**
   - Live pre-execution guard across hosts (`IMMUNE_GUARD=off|warn|ask|deny`) with chained-command & flag-order hardening, quote-aware SQL DDL protection, secret-literal scanning, safe rewrites (e.g., `git push --force` → `git push --force-with-lease`), and persistent `guard_events` auditing.
   - Full MCP v4 surface (**27 tools**, **5 live resources**, **3 workflow prompts**), **12 built-in seed packs (72 rules)**, deterministic `.immune/vaccine.lock.json` lockfiles (`immune vaccinate`), and cross-host swarm federation (`immune federate`).

See [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) and [CHANGELOG.md](CHANGELOG.md) for full measurements and history.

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
