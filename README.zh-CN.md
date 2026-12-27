# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [GalGame?](https://meat-daemon-404.github.io/agent-immune/)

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

## v3.0.0 三大核心特性

1. **执行前爆炸半径守卫与自动无损改写（`core/guard.ts` · `immune guard`）**
   - 在 Shell 或高危工具真正落盘执行**之前**进行同步拦截，内置 7 条高危基线策略（`BUILTIN_GUARD_POLICIES`，涵盖 `rm -rf /`、向主分支 `git push --force`、无备份 `DROP TABLE`、递归 `chmod 777`、硬编码密钥提交等）并融合本地高置信度（`confidence >= 0.72`）抗体。
   - 输出 **0–100 爆炸半径风险评分**（`allow` / `warn` / `rewrite` / `block`），并自动给出或执行安全改写命令（例如将 `git push --force` 自动改写为 `git push --force-with-lease`）。
2. **项目级 DNA 疫苗锁文件（`core/vaccine.ts` · `immune vaccinate`）**
   - 将当前仓库验证通过的高置信度抗体编译为带 SHA-256 完整性签名的 `.immune/vaccine.lock.json` 锁文件，直接纳入 Git 版本控制。
   - 团队成员或 CI 智能体克隆仓库后运行 `immune vaccinate --apply`，首轮对话即可继承项目全部历史踩坑记忆。
3. **跨平台群体免疫联邦（`core/federate.ts` · `immune federate`）**
   - 自动扫描本机全部智能体的 SQLite 免疫库，基于置信度加权共识（`federateSwarmRules`）跨库去重合并，并生成暗色拓扑大盘 SVG（`renderFederationSvg`）。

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
