# agent-immune (`dsh-immune-system`)

[![npm version](https://img.shields.io/npm/v/dsh-immune-system?color=00b894&logo=npm)](https://www.npmjs.com/package/dsh-immune-system)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-orange.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://github.com/meat-daemon-404/agent-immune)
[![Tests](https://img.shields.io/badge/Tests-node%3Atest-3178C6)](https://github.com/meat-daemon-404/agent-immune/tree/main/test)

[English](README.md) | [简体中文](README.zh-CN.md) | [别点(真能玩)](https://meat-daemon-404.github.io/agent-immune/)

<p align="center">
  <img src="docs/hero.svg" alt="agent-immune" width="760">
</p>

## 它解决什么问题

用 AI 写代码最烦的一件事，就是同一个坑踩完，下个会话它又忘了。同样的 Windows 路径报错、同样的忘了先读文件就改、同样的往主分支强推——每次都得人再提醒一遍。

**agent-immune** 就是给 AI 编程助手装的本地避坑记忆库。工具调用「报错 → 修好」之后，它会把经验浓缩成一条简短规则（什么时候触发 → 别干什么 → 该怎么做）存进本地 SQLite。下次快踩同一个坑时，提前弹一句提醒，或者直接把危险命令改成安全写法。

不需要云账号，没有第三方运行时依赖，数据全在你自己电脑上。

## 怎么工作的

1. **抓坑**：监听工具调用里的「失败 → 修复」过程，也会在危险命令执行前先扫一眼。
2. **洗净**：自动去掉密钥、本机用户名和没营养的原始日志，只把真正能复用的经验存进 SQLite（支持中英文混合检索）。
3. **提醒与拦截**：下次对话快碰到类似问题时把规则塞给助手，高危操作提前提示或改写。

<p align="center">
  <img src="docs/dashboard.png" alt="agent-immune 本地看板" width="820">
</p>

## 核心功能

- **踩坑记忆库（`immune recall` / `ui`）**：从真实会话里沉淀经验，附带纯本地离线看板（只绑 `127.0.0.1`），方便查规则、看命中或手动退役。
- **危险命令拦截（`immune guard`）**：内置 12 条高危规则，覆盖 `rm -rf /`、`git push --force`、`DROP TABLE`、递归 `chmod 777`、硬编码密钥、包管理器混用等，用 `IMMUNE_GUARD=off|warn|ask|deny` 控制严格程度。
- **随项目带走（`immune vaccinate`）**：把验证过的规则导出成 `.immune/vaccine.lock.json` 提交进 Git，队友或 CI 第一轮就带着历史避坑经验干活。
- **跨工具合并（`immune federate`）**：把本机 Claude Code、Codex、Cursor、Gemini CLI、ZCode、DSH 各自的库合到一起，不用重复交学费。
- **开箱即用 & 支持 MCP（`immune mcp`）**：带 27 个 MCP 工具、5 个实时资源、3 个常用 Prompt，以及 12 套精选种子包（72 条规则，覆盖 Git、Docker、SQL 迁移、Next.js、Windows Shell、Rust 等）。

## 快速开始

需要 Node.js 22.19+ 或 24+。

```bash
npm install -g dsh-immune-system
immune --help
immune connect --help
```

按你在用的工具选一条执行（只会改对应工具的配置）：

| 宿主 | 接入方式 |
| :--- | :--- |
| Claude Code | `immune connect claude-code` |
| Codex CLI | `immune connect codex` |
| Cursor | `immune connect cursor` |
| Gemini CLI | `immune connect gemini-cli` |
| Windsurf | `immune connect windsurf` |
| ZCode | [plugin.json](dsh-immune-system/.zcode-plugin/plugin.json) |
| DeepSeek Harness (DSH) | [DSH README](dsh-immune-system/README.md) |

随时可以跑 `immune doctor` 检查数据库、hook、校验链和守卫状态。

## v4.2.0 改了什么

- **老库自动大扫除**：升级后第一次打开旧 v4 库，会自动补跑一次清洗，把以前误收进来的闲聊片段和插件自身日志隔离出去。本机真实库实测，有效注入占比从 **34.2% 提到了 100.0%**。
- **烂规则不再一直霸榜**：老失败或老被忽略的规则会自动往后排，不会只因为触发次数多就一直占坑。
- **万条规则也跑得动**：去掉了写库和搜中文时的慢扫描。10,000 条规则实测，写入从 `30.7 s` 降到 `4.0 s`（**7.6×**），查询中位数从 `22.7 ms` 降到 `0.26 ms`（**87×**），p95 从 `31.2 ms` 降到 `0.50 ms`（**62×**）。

完整实测数据见 [docs/FIRST-PRINCIPLES-V42.md](docs/FIRST-PRINCIPLES-V42.md) 和 [CHANGELOG.md](CHANGELOG.md)。

## 坦诚说明（边界）

- **不是安全沙箱**：`immune guard` 用来防手滑和常见事故，防不住刻意绕过或恶意脚本。
- **默认只提醒不硬拦**：学到的经验规则只作为提示给助手；只有内置高危规则在你开启 `ask`/`deny` 后才会真正拦截。
- **纯本地也能跑**：配了大模型可以帮忙把规则润色得更顺，不配也能离线抓坑、检索和拦截。

## 本地开发与验证

```bash
npm ci
npm run build
npm run check
npm test
```

## 许可证

[MITNC-1.1（MIT + No Capture）](LICENSE) —— 源代码可用许可证（`LicenseRef-MITNC-1.1`，非 OSI 开源协议）。独立用户依然可以搭配任意 AI 工具（包括 Claude Code）正常使用；此前已按 MIT 发布的旧版本仍按 MIT 算。
