# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-orange.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

<p align="center">
  <img src="docs/hero.svg" alt="agent-immune" width="760">
</p>

## Why it exists

AI coding agents forget the lessons you just paid for. Next session, the same agent runs `git push --force` on `main`, trips over the same Windows path bug, or forgets to read a file before editing it.

**agent-immune** fixes that locally. Every time a tool call fails and then gets fixed, it saves a short lesson (`trigger -> avoid -> do`) in a local SQLite database. Next time the agent is about to hit the same trap, it gets a quiet heads-up—or a safer command rewrite—before the mistake repeats.

No cloud account required. Zero runtime dependencies. Everything runs on your machine.

## How it works

1. **Catch**: watches tool calls for `failed -> fixed` sequences (or catches risky commands before they run).
2. **Distil**: cleans out secrets, local usernames, and noisy raw dumps, then stores the reusable lesson in SQLite with FTS5 + CJK bigram search.
3. **Recall & guard**: injects relevant lessons back on future prompts and flags dangerous shell/file actions before execution.

<p align="center">
  <img src="docs/dashboard.png" alt="agent-immune local dashboard" width="820">
</p>

## Key features

- **Pitfall memory (`immune recall` / `ui`)**: learns from your real sessions and gives you an offline local dashboard (`127.0.0.1`) to browse, search, or retire rules.
- **Pre-flight command guard (`immune guard`)**: 12 built-in safety checks covering `rm -rf /`, `git push --force`, `DROP TABLE`, recursive `chmod 777`, hardcoded secrets, and lockfile drift. Set `IMMUNE_GUARD=off|warn|ask|deny`.
- **Share with your repo (`immune vaccinate`)**: exports verified rules into `.immune/vaccine.lock.json` so teammates and CI agents start with the same lessons on turn 1.
- **Sync across tools (`immune federate`)**: merges rule libraries from Claude Code, Codex, Cursor, Gemini CLI, ZCode, and DSH on one machine.
- **MCP ready (`immune mcp`)**: ships 27 tools, 5 live resources, 3 workflow prompts, and 12 starter rule packs (72 curated rules for Git, Docker, SQL migrations, Next.js, Windows shells, Rust, and more).

## Quick start

Requires Node.js 22.19+ or 24+.

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
```

Pick the tool you use (each `connect` command only updates that host's config):

| Host | Setup |
| :--- | :--- |
| Claude Code | `immune connect claude-code` |
| Codex CLI | `immune connect codex` |
| Cursor | `immune connect cursor` |
| Gemini CLI | `immune connect gemini-cli` |
| Windsurf | `immune connect windsurf` |
| ZCode | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | [DSH README](dsh-immune-system/README.md) |

Run `immune doctor` anytime to check the database, hooks, receipt chain, and guard status.

## What changed in v4.2.0

- **Automatic cleanup for old libraries**: existing v4 databases run the updated hygiene pass once on open, quarantining accidental chat fragments and plugin self-logs. On our real local databases, clean signal rose from **34.2% to 100.0%**.
- **Bad rules sink instead of sticking on top**: rules with repeated failures or ignores are now ranked down rather than dominating just because they fired often.
- **Fast even at 10,000 rules**: replaced slow table scans with FTS5 and a CJK bigram index. At 10k rules, inserts dropped from `30.7 s` to `4.0 s` (**7.6×**), median search from `22.7 ms` to `0.26 ms` (**87×**), and p95 from `31.2 ms` to `0.50 ms` (**62×**).

Full numbers: [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) · [CHANGELOG.md](CHANGELOG.md).

## Honest boundaries

- **Not a security sandbox**: `immune guard` catches common footguns and accidental leaks, not a determined attacker or arbitrary script execution.
- **Advisory by default**: learned rules remind the agent instead of hard-blocking commands; only built-in high-risk rules trigger `ask`/`deny` when you opt in.
- **Local-first**: an optional LLM can polish noisy rules, but rule capture, search, and guards work fully offline.

## Development

```bash
npm ci
npm run build
npm run check
npm test
```

## License

[MITNC-1.1 (MIT + No Capture)](LICENSE) — source-available license (`LicenseRef-MITNC-1.1`, not OSI open source). Independent users remain free to run this project with any AI tool (including Claude Code). Earlier releases published under MIT remain under MIT.
