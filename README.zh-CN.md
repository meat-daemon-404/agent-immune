# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

给 AI 编程助手用的本地避坑记忆库：它把工具「报错 → 修好」的经验存进本地 SQLite，下次快踩同一个坑之前提前提醒。

## 快速开始

需要 Node.js 22.19+ 或 24+。

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
```

按你在用的宿主选一条执行（只会改对应宿主的配置文件）：

| 宿主 | 接入方式 |
| :--- | :--- |
| Claude Code | `immune connect claude-code` |
| Codex CLI | `immune connect codex` |
| Cursor | `immune connect cursor` |
| Gemini CLI | `immune connect gemini-cli` |
| Windsurf | `immune connect windsurf` |
| ZCode | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | [DSH README](dsh-immune-system/README.md) |

## 能做什么

- **记住修过的坑**：自动收集失败后修好的操作，下次遇到类似命令或报错时弹提示。
- **拦一下危险命令**（`immune guard`）：内置 12 条高危规则（`rm -rf /`、`git push --force`、`DROP TABLE`、密钥泄露等），能给出安全改写。通过 `IMMUNE_GUARD=off|warn|ask|deny` 控制严格程度。
- **跨仓库 / 跨工具复用**（`immune vaccinate` / `immune federate`）：把验证过的规则导出成 `.immune/vaccine.lock.json` 跟 Git 走，或者合并本机不同 Agent 的库。
- **支持 MCP**：带 27 个工具、5 个资源、3 个常用 Prompt，以及 12 套开箱即用的种子规则包（72 条）。

## v4.2.0 改了什么

- **清掉库里的脏规则**：老的 v4 库打开时会自动补跑一次清洗，把误收进来的闲聊片段和插件自身日志隔离出去。本机真实库实测，有效注入占比从 **34.2% 提到了 100.0%**。
- **不再让烂规则一直霸榜**：老失败或老被忽略的规则会自动往后排，不会因为触发次数多就一直占坑。
- **规则多了也快**：去掉了写库和搜中文时的慢扫描。10,000 条规则实测，写入从 `30.7 s` 降到 `4.0 s`（**7.6×**），查询中位数从 `22.7 ms` 降到 `0.26 ms`（**87×**），p95 从 `31.2 ms` 降到 `0.50 ms`（**62×**）。

更多细节见 [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) 和 [CHANGELOG.md](CHANGELOG.md)。

## 本地开发与验证

```bash
npm ci
npm run build
npm run check
npm test
```

## 许可证

[MIT](LICENSE)
