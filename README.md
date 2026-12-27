# 我在 GitHub 急诊科靠生吞报错成神

> **这是 [meat-daemon-404/agent-immune](https://github.com/meat-daemon-404/agent-immune) 的独立 GalGame 编年史版 README 与可游玩部署仓库。**
> 上游仓库原版技术 README 完整保留未改动（参考副本见 [docs/README.original-agent-immune.md](docs/README.original-agent-immune.md)）。

[![Play Online](https://img.shields.io/badge/在线开玩-GitHub%20Pages-7C3AED?style=flat-square)](https://meat-daemon-404.github.io/agent-immune/)
[![Engine: WebGAL 4.6.2](https://img.shields.io/badge/引擎-WebGAL%204.6.2-22D3EE?style=flat-square)](https://github.com/OpenWebGAL/WebGAL)
[![Voice: qwen3-tts-flash](https://img.shields.io/badge/配音-qwen3--tts--flash%20(48%E5%8F%A5)-22C55E?style=flat-square)](#配音阵容)
[![Source Repo](https://img.shields.io/badge/原型仓库-agent--immune-3178C6?style=flat-square)](https://github.com/meat-daemon-404/agent-immune)

---

## 直接开玩

**在线地址**：https://meat-daemon-404.github.io/agent-immune/

点开链接 → 点击画面 → 选择「简体中文」→ 点击「开始游戏」（建议打开声音，全剧 48 句 `qwen3-tts-flash` 真人级配音）。

## 这是什么

基于 [RhoPaper/Repo2Gal](https://github.com/RhoPaper/Repo2Gal)（Windows `--asset-pack` 兼容试水分支）生成的**可游玩视觉小说开源项目文档**。

虽然画风是「赛博三甲急诊科 + 生吞报错刺身 + FTS5 胃酸反刍抗体」的猎奇喜剧，但剧中的**所有版本号、日期、PR 编号、Issue #4 根因分析与提交统计均严格来自真实仓库 `meat-daemon-404/agent-immune`**：

- 建仓起点：`2026-11-04`（原名 `dsh-immune-system`）
- 统计节点（截至 `2026-12-27`）：**73 个 Release**、**218 次提交**（`meat-daemon-404`）+ **3 次提交**（`dependabot[bot]`）、**19 个 Issue/PR**
- 关键转折：
  - `2026-11-05`：单日连飙 `v0.5.2` → `v0.9.0`
  - `2026-11-10`：`v1.0.56` 更名 `agent-immune`，保留 npm 包名 `dsh-immune-system`
  - `2026-11-13`：社区访客 `senxppp` 提交 Issue #4，精准定位 `dsh/src/dsh-adapter.ts:483-491` 的 `source.kind` 排异 bug 并附 1 行修复
  - `2026-11-18`：`v2.3.0` 扩展至 13 个 Agent 宿主生态 + Explainable Recall Simulator
  - `2026-11-21`：单日四连跳 `v3.0.1` → `v4.1.0`（Pre-Flight Guard、`vaccine.lock.json`、Swarm Federation、`splitShellSegments`）
  - `2026-12-12`–`2026-12-27`：PR #10–#19 工程打磨（手写笔记保护、Zsh 补全、CRLF 保留、非 UTF-8 放行、写入前参数校验）

## 配音阵容

| 角色 ID | 剧内人设 | 阿里云百炼 `qwen3-tts-flash` 音色 |
|---|---|---|
| `agentimmune` | SQLite 胃袋科抗体萝莉 | `Bunny`（萌小姬） |
| `meatdaemon404` | 冰美式续命深夜肝帝 | `Vincent`（田叔烟嗓） |
| `senxppp` | 维度裂缝降临的法医审判长 | `Neil`（阿闻播音腔） |
| `dependabotbot` | 半夜夺命依赖外卖员 | `Cherry`（阳光小姐姐） |
| `narrator` | 深夜冷幽默旁白 | `Serena`（知性温柔旁白） |

## 剧情分支图

```mermaid
flowchart TD
    A["序章：凌晨四点 GitHub 急诊科开张"] --> B["单日五连发 v0.5.2 - v0.9.0"]
    B --> C["更名手术：v1.0.56 agent-immune"]
    C --> D["法医空降：senxppp 解剖 Issue #4"]
    D --> E{"扯断红线还是蓝线？"}
    E -->|红线| F["缝合复活 + 13 宿主吞噬计划"]
    E -->|蓝线| G["v3.0 - v4.1 防爆颈环与疫苗锁"]
    F --> H["汇合：v4.0.0 - v4.1.0 安全漏洞清零"]
    G --> H
    H --> I["十二月绣花期：PR #10 - #19"]
    I --> J{"选择变异结局"}
    J --> K["合体飞升结局（赛博肝帝成仙）"]
    J --> L["永久留院结局（急诊科无尽轮班）"]
```

## 目录结构

```text
agent-immune-galgame/
├── index.html                           # WebGAL 4.6.2 入口
├── assets/                              # 引擎前端资源（相对路径，兼容子路径托管）
├── game/
│   ├── config.txt                       # 游戏标题与存档键配置
│   ├── scene/start.txt                  # 已编译校验并挂接 48 句配音的剧本
│   ├── background/                      # CC0 编年史背景图
│   ├── figure/                          # CC0 引导者立绘
│   ├── bgm/                             # CC0 与模板背景音乐
│   └── vocal/                           # 48 句 qwen3-tts-flash 24kHz WAV 配音
├── scripts/
│   ├── agent-immune-unhinged.txt        # 原始未绑定语音的 WebGAL 脚本源
│   └── gen_voices.py                    # 批量配音脚本（需自行通过环境变量提供 Key）
├── docs/
│   └── README.original-agent-immune.md  # 原版技术 README 参考副本
├── third_party/                         # 引擎与素材许可证全文
├── THIRD_PARTY_NOTICES.md               # 第三方声明汇总
└── .nojekyll                            # 禁用 GitHub Pages Jekyll 处理
```

## 本地预览

```bash
python -m http.server 8000
# 浏览器打开 http://localhost:8000
```

## 致谢与许可证

- **原型仓库**：[meat-daemon-404/agent-immune](https://github.com/meat-daemon-404/agent-immune)（MIT）
- **生成工具**：[RhoPaper/Repo2Gal](https://github.com/RhoPaper/Repo2Gal)（GPL-3.0）
- **视觉小说引擎**：[OpenWebGAL/WebGAL](https://github.com/OpenWebGAL/WebGAL) `4.6.2`（MPL-2.0，详见 `third_party/WebGAL/LICENSE`）
- **立绘/背景/BGM**：`@repo2gal/example-cc0-chronicle@1.1.0`（CC0-1.0，详见 `THIRD_PARTY_NOTICES.md`）
- **语音合成**：阿里云百炼 `qwen3-tts-flash`（生成后静态打包，本仓库不含任何 API Key）
