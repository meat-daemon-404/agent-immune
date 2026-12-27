# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

A local memory layer that stops AI coding agents from making the same mistake twice. When a tool call fails and then gets fixed, it saves the lesson in a local SQLite database and reminds the agent before it hits the same trap again.

## Quick start

Requires Node.js 22.19+ or 24+.

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
```

Pick the host you use (each `connect` command only touches that host's config):

| Host | Command |
| :--- | :--- |
| Claude Code | `immune connect claude-code` |
| Codex CLI | `immune connect codex` |
| Cursor | `immune connect cursor` |
| Gemini CLI | `immune connect gemini-cli` |
| Windsurf | `immune connect windsurf` |
| ZCode | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | [DSH README](dsh-immune-system/README.md) |

## What it does

- **Remembers past fixes**: turns `failed -> fixed` tool runs into short rules and brings them back when a similar command or error shows up.
- **Catches risky commands first** (`immune guard`): checks commands against 12 built-in safety rules (like `rm -rf /`, `git push --force`, `DROP TABLE`, leaked secrets) and suggests safer rewrites. Control behavior with `IMMUNE_GUARD=off|warn|ask|deny`.
- **Shares rules across repos and teammates** (`immune vaccinate` / `immune federate`): exports project-tested rules into `.immune/vaccine.lock.json` and merges libraries from different local agents.
- **Works with MCP**: ships 27 tools, 5 live resources, 3 workflow prompts, and 12 built-in starter rule packs (72 rules).

## What changed in v4.2.0

- **Cleaner rule library**: existing v4 databases now run the updated cleanup automatically on open, moving chat fragments and self-logs out of active recall. On our real local databases, useful signal went from **34.2% to 100.0%**.
- **Noisy rules stop sticking to the top**: rules with lots of failures or ignores now get pushed down in ranking instead of winning just because they fired often.
- **Much faster at 10,000 rules**: replaced slow table scans with FTS5 and a CJK bigram index. At 10k rules, inserts dropped from `30.7 s` to `4.0 s` (**7.6×**), median search from `22.7 ms` to `0.26 ms` (**87×**), and p95 from `31.2 ms` to `0.50 ms` (**62×**).

Details: [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) · [CHANGELOG.md](CHANGELOG.md).

## Development

```bash
npm ci
npm run build
npm run check
npm test
```

## License

[MIT](LICENSE)
