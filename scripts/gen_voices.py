#!/usr/bin/env python3
"""为 trials/agent-immune/output/game/scene/start.txt 批量生成语音并自动挂接。

支持三种模式：
1. --provider dashscope (阿里云百炼 qwen3-tts-flash，真人感强 + 抽象反差音色):
   读取环境变量 DASHSCOPE_API_KEY，调用 DashScope HTTP API。
2. --provider gemini (Google Gemini TTS):
   读取环境变量 GEMINI_API_KEY，调用 Google Gemini TTS REST API。
3. --provider edge-dialect (零 Key 抽象整活备选):
   调用本机已安装的 edge-tts，用方言/反差音色合成 .mp3。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = ROOT / "output"
SCENE_FILE = OUTPUT_DIR / "game" / "scene" / "start.txt"
VOCAL_DIR = OUTPUT_DIR / "game" / "vocal"

# 阿里云百炼 qwen3-tts-flash 极度抽象反差音色表
DASHSCOPE_CAST: dict[str, str] = {
    "agentimmune": "Bunny",     # 萌小姬：软萌萝莉音念赛博急诊科狠话
    "meatdaemon404": "Vincent", # 田叔：沙哑烟嗓江湖大叔喊凌晨发版
    "senxppp": "Neil",          # 阿闻：新闻联播腔宣读源码行号与根因
    "dependabotbot": "Cherry",  # 阳光元气小姐姐配依赖外卖员
    "narrator": "Serena",       # 知性温柔小姐姐配发癫旁白
}

# 每个角色的 Google Gemini TTS 音色与表演导演指令
GEMINI_CAST: dict[str, tuple[str, str]] = {
    "agentimmune": (
        "Aoede",
        "语速轻快略带吐槽感，像熬夜值班又毒舌的赛博急诊科档案姬，关键处有自然停顿和憋笑感",
    ),
    "meatdaemon404": (
        "Fenrir",
        "凌晨四点喝了三杯冰美式的亢奋程序员，热血破防、情绪起伏夸张、语速偏快",
    ),
    "senxppp": (
        "Charon",
        "极其淡定冷静、优雅克制的技术侦察大佬，像拿手术刀宣读诊断书一样吐字清晰",
    ),
    "dependabotbot": (
        "Puck",
        "过度热情、礼貌到有点魔性的外卖提示机器人，轻快上扬",
    ),
    "narrator": (
        "Algenib",
        "低沉有画面感的深夜电台纪录片旁白，带一点冷幽默的反差感",
    ),
}

# 零 Key 方言整活备选（仅在显式指定 --provider edge-dialect 时使用）
EDGE_CAST: dict[str, tuple[str, str]] = {
    "agentimmune": ("zh-CN-XiaoyiNeural", "+10%"),
    "meatdaemon404": ("zh-CN-YunxiNeural", "+18%"),
    "senxppp": ("zh-CN-shaanxi-XiaoniNeural", "+0%"),
    "dependabotbot": ("zh-CN-liaoning-XiaobeiNeural", "+12%"),
    "narrator": ("zh-CN-YunjianNeural", "-4%"),
}

CONTROL_CMDS = {
    "bgm",
    "changeBg",
    "changeFigure",
    "intro",
    "label",
    "jumpLabel",
    "choose",
    "end",
}

VOICE_ARG_RE = re.compile(r" -v_\d{3}_[a-z0-9_]+\.(?:wav|mp3)")


def unescape_webgal_text(text: str) -> str:
    for ch in (";", ":", ",", "."):
        text = text.replace("\\" + ch, ch)
    return text.strip()


def parse_dialogue_line(line: str) -> tuple[str, str, str] | None:
    """返回 (speaker_key, spoken_text, tail_args)；非台词行返回 None。"""
    stripped = line.strip()
    if not stripped or stripped.startswith(";") or not stripped.endswith(";"):
        return None
    body = stripped[:-1]
    if ":" not in body:
        return None
    cmd, content = body.split(":", 1)
    cmd = cmd.strip()
    if cmd in CONTROL_CMDS:
        return None
    # 剥离已挂接的旧语音参数
    content = VOICE_ARG_RE.sub("", content)
    if cmd == "say":
        if " -clear" in content:
            spoken = content.replace(" -clear", "").strip()
            return ("narrator", unescape_webgal_text(spoken), " -clear")
        return ("narrator", unescape_webgal_text(content), "")
    return (cmd, unescape_webgal_text(content), "")


def write_pcm_wav(path: Path, pcm_bytes: bytes, sample_rate: int = 24000) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)


def synth_gemini(text: str, speaker: str, out_path: Path, *, api_key: str, model: str) -> None:
    voice_name, style = GEMINI_CAST.get(speaker, GEMINI_CAST["narrator"])
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}"
        f":generateContent?key={api_key}"
    )
    prompt = f"用中文按以下表演风格自然朗读冒号后的台词（不要念出指令本身）：{style}：{text}"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {"voiceName": voice_name},
                }
            },
        },
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    parts = data["candidates"][0]["content"]["parts"]
    inline = next(p["inlineData"] for p in parts if "inlineData" in p)
    raw = base64.b64decode(inline["data"])
    mime = inline.get("mimeType", "")
    if "wav" in mime:
        out_path.write_bytes(raw)
    else:
        write_pcm_wav(out_path, raw, sample_rate=24000)


def synth_dashscope(
    text: str,
    speaker: str,
    out_path: Path,
    *,
    api_key: str,
    model: str,
    endpoint: str,
) -> None:
    voice = DASHSCOPE_CAST.get(speaker, DASHSCOPE_CAST["narrator"])
    payload = {
        "model": model,
        "input": {
            "text": text,
            "voice": voice,
        },
        "parameters": {
            "language_type": "Auto",
        },
    }
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    audio = (data.get("output") or {}).get("audio") or {}
    audio_url = audio.get("url")
    audio_b64 = audio.get("data")
    if audio_url:
        with urllib.request.urlopen(audio_url, timeout=90) as aresp:
            out_path.write_bytes(aresp.read())
        return
    if audio_b64:
        raw = base64.b64decode(audio_b64)
        if raw.startswith(b"RIFF"):
            out_path.write_bytes(raw)
        else:
            write_pcm_wav(out_path, raw, sample_rate=24000)
        return
    raise RuntimeError(f"DashScope 响应不含 audio.url/data: {str(data)[:300]}")


def synth_edge(text: str, speaker: str, out_path: Path, *, edge_bin: str) -> None:
    voice, rate = EDGE_CAST.get(speaker, EDGE_CAST["narrator"])
    subprocess.run(
        [edge_bin, "--voice", voice, f"--rate={rate}", "--text", text, "--write-media", str(out_path)],
        check=True,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="批量为 WebGAL 剧本配音并写回 start.txt")
    parser.add_argument("--provider", choices=("dashscope", "gemini", "edge-dialect"), default="dashscope")
    parser.add_argument("--model", default="")
    parser.add_argument(
        "--dashscope-endpoint",
        default="https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    )
    parser.add_argument("--edge-bin", default="edge-tts")
    parser.add_argument("--limit", type=int, default=0, help="仅生成前 N 句用于快速试听（0=全部）")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if not args.model:
        args.model = "qwen3-tts-flash" if args.provider == "dashscope" else "gemini-2.5-flash-preview-tts"

    dash_key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if args.provider == "dashscope" and not args.dry_run and not dash_key:
        print("ERR: 未设置 DASHSCOPE_API_KEY 环境变量", file=sys.stderr)
        return 2
    if args.provider == "gemini" and not args.dry_run and not gemini_key:
        print("ERR: 未设置 GEMINI_API_KEY 环境变量", file=sys.stderr)
        return 2

    lines = SCENE_FILE.read_text(encoding="utf-8").splitlines()
    VOCAL_DIR.mkdir(parents=True, exist_ok=True)
    ext = "mp3" if args.provider == "edge-dialect" else "wav"

    new_lines: list[str] = []
    idx = 0
    generated = 0
    for line in lines:
        parsed = parse_dialogue_line(line)
        if not parsed:
            new_lines.append(line)
            continue
        speaker, spoken, tail = parsed
        idx += 1
        if args.limit and idx > args.limit:
            new_lines.append(line)
            continue
        filename = f"v_{idx:03d}_{speaker}.{ext}"
        out_path = VOCAL_DIR / filename
        if args.dry_run:
            print(f"[{idx:03d}] {speaker:14s} -> {filename} | {spoken[:48]}")
            new_lines.append(line)
            continue
        if not out_path.exists():
            print(f"合成 {filename} ({args.provider}) ...")
            try:
                if args.provider == "dashscope":
                    synth_dashscope(
                        spoken,
                        speaker,
                        out_path,
                        api_key=dash_key,
                        model=args.model,
                        endpoint=args.dashscope_endpoint,
                    )
                    time.sleep(0.25)
                elif args.provider == "gemini":
                    synth_gemini(spoken, speaker, out_path, api_key=gemini_key, model=args.model)
                    time.sleep(0.4)
                else:
                    synth_edge(spoken, speaker, out_path, edge_bin=args.edge_bin)
                generated += 1
            except urllib.error.HTTPError as exc:
                print(f"ERR HTTP {exc.code} on {filename}: {exc.read().decode('utf-8', 'ignore')[:300]}", file=sys.stderr)
                return 1
        # 挂接到 WebGAL 语句（保留原有 -clear 等参数）
        base_stmt = VOICE_ARG_RE.sub("", line.strip()[:-1])
        new_lines.append(f"{base_stmt} -{filename};")

    if not args.dry_run:
        SCENE_FILE.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
        print(f"完成：本次新生成 {generated} 条，总配音句数 {idx}，已写回 {SCENE_FILE}")
    else:
        print(f"dry-run 完成：共识别 {idx} 句可配音台词")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
