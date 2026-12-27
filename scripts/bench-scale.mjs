/**
 * Scale benchmark (v4.2): measures real FTS5 trigram + cjk_bigrams inverted
 * index + rerank latency across 300 / 3,000 / 10,000 rules.
 *
 * Usage: node scripts/bench-scale.mjs
 */

import { ImmuneStore } from '../dsh-immune-system/dist/core/store/index.js';

const TIERS = [300, 3000, 10000];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

let allOk = true;
for (const N of TIERS) {
  const store = new ImmuneStore({ dbPath: ':memory:' });
  const t0 = Date.now();
  store.db.exec('BEGIN');
  for (let i = 0; i < N; i += 1) {
    store.insert({
      trigger_pattern: `topic${i} 主题${i} 错误码E${1000 + i} module${i}.ts`,
      symptom: `场景${i} 环境变量 编码 冲突 failure-${i}`,
      prescription: `修复场景${i} 的确定性步骤 step-${i}`,
      tool_name: 'Bash',
    });
  }
  store.db.exec('COMMIT');
  const indexMs = Date.now() - t0;

  const queries = [];
  const step = Math.max(5, Math.floor(N / 50));
  for (let i = 0; i < N; i += step) queries.push(`主题${i} 怎么解决`);
  queries.push('前端 读不到 环境变量', '中文 搜索 不到', '容器 写文件 没权限', '换行符 改动 整个文件');
  queries.push('帮我写一首诗', 'k8s 调度', '看看现状');

  const latencies = [];
  for (const q of queries) {
    const t = process.hrtime.bigint();
    store.match(q, { limit: 3, sessionId: `scale-${N}`, suppressRepeats: true });
    latencies.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  latencies.sort((a, b) => a - b);

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = latencies[latencies.length - 1];
  const gateIndex = N <= 300 ? 10_000 : 30_000;
  const gateP95 = N <= 300 ? 50 : N <= 3000 ? 80 : 120;
  const ok = indexMs < gateIndex && p95 < gateP95;
  if (!ok) allOk = false;

  console.log(
    `[N=${String(N).padStart(5)}] indexed in ${indexMs} ms (${(indexMs / N).toFixed(2)} ms/rule) | ${queries.length} matches: p50 ${p50.toFixed(2)} ms · p95 ${p95.toFixed(2)} ms · max ${max.toFixed(2)} ms | gate: ${ok ? 'ok' : 'FAIL'}`,
  );
  store.close();
}

process.exitCode = allOk ? 0 : 1;
