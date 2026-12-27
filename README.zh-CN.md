# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

> **面向 AI 编程智能体的自进化踩坑免疫系统与执行前爆炸半径拦截器** —— 自动捕获每一次 `失败 → 修复` 的工具调用回合，提炼为可复用的**数字抗体（Antibody）**存入本地 `SQLite + FTS5`，在危险命令执行前进行 0–100 爆炸半径确定性评分与安全改写（`immune guard`），编译可随 Git 提交的 `.immune/vaccine.lock.json` 项目疫苗锁文件（`immune vaccinate`），并支持跨 7 大智能体平台的群体记忆联邦合并（`immune federate`）。

## 宿主接入示例

先运行 `immune connect --help` 查看支持的宿主。下列 `connect` 命令会修改所选宿主的配置，只运行需要的那一条。

| 平台 | 接入方式 | 命令或插件入口 |
| :--- | :--- | :--- |
| Claude Code | Hooks | `immune connect claude-code` |
| Codex CLI | Hooks | `immune connect codex` |
| Cursor | Hooks + MCP | `immune connect cursor` |
| Gemini CLI | Hooks | `immune connect gemini-cli` |
| Windsurf | MCP | `immune connect windsurf` |
| ZCode | Plugin | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | Cordis | [DSH README](dsh-immune-system/README.md) |

## v4.2.0 核心特性

1. **第一性原理卫生自愈与抗腐败重排（`core/hygiene.ts`、`core/store/open.ts`、`core/store/rerank.ts`）**
   - 通过 `meta.hygiene_policy_version`（`v2`）将一次性 `repairLibraryHygiene()` 和 `cjk_bigrams` 回填与 `PRAGMA user_version` 解耦，已达 `v4` 的存量数据库打开时自动完成一次清洗，隔离闲聊片段与插件源码自噪声。
   - 在 `rerank()` 引入 Wilson 置信下界可靠性系数（`wilsonLowerBound`、`effectiveReliabilityFactor`），让高失败/高忽略的噪声规则不再靠膨胀的 `hit_count` 长期霸榜。
   - 本地生产库实测（`node scripts/bench-real-corpus.mjs`）：清洗后跨宿主注入信噪比从 **34.2% 提升至 100.0%**。
2. **O(log N) 索引与万级规则 87× 提速（`core/store/antibodies.ts`、`core/store/schema.ts`）**
   - 将 `findMergeCandidates()` 中每条写入 8 次全表 `LIKE '%token%'` 扫描替换为 `antibodies_fts MATCH`，新增增量 `cjk_bigrams(gram, rule_id, in_trigger)` B-tree 倒排索引（过滤 `df > 300` 高频停用 gram）及单调 `meta.rules_epoch`。
   - `scripts/bench-scale.mjs` 实测（**10,000 条规则**）：写入 `30,707 ms → 4,041 ms`（**7.6×**，稳定 `0.40 ms/条`），查询 `p50` `22.67 ms → 0.26 ms`（**87.2×**），`p95` `31.23 ms → 0.50 ms`（**62.5×**）。
3. **统一实时 Pre-Flight 守卫（12 条策略）与 MCP v4（`core/guard.ts`、`core/runtime.ts`、`zcode/src/mcp-server.ts`）**
   - 跨宿主实时执行前守卫（`IMMUNE_GUARD=off|warn|ask|deny`），覆盖链式命令与参数乱序绕过、引号感知 SQL DDL、密钥扫描、安全改写（如 `git push --force` → `git push --force-with-lease`）与 `guard_events` 持久化审计。
   - 完整 MCP v4 协议（**27 个工具**、**5 个实时资源**、**3 个工作流 Prompt**）、**12 套内置种子包（72 条规则）**、`.immune/vaccine.lock.json` 项目疫苗锁（`immune vaccinate`）及跨宿主联邦合并（`immune federate`）。

完整实测数据与变更记录见 [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 快速开始

使用 Node.js 22.19+（22.x）或 24 及以上版本。先查看 CLI 帮助，无需修改宿主配置。

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
immune guard --help
immune vaccinate --help
immune federate --help
```

## 验证与构建

```bash
npm ci
npm run build     # TypeScript 严格检查并编译到 dsh-immune-system/dist/
npm run check     # 核对版本和构建产物
npm test          # 使用 Node.js 内置测试运行器执行 test/*.test.mjs
```

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
