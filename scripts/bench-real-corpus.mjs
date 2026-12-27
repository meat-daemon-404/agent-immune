#!/usr/bin/env node
/**
 * Real-world multi-host corpus & production DB hygiene benchmark (read-only).
 *
 * Audits local immune SQLite databases (cloning into :memory: before running
 * hygiene dry-runs so production files are NEVER mutated) and measures the
 * cross-host, multi-model session corpus on disk.
 *
 * Usage: node scripts/bench-real-corpus.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { repairLibraryHygiene, classifyRuleQuality } from '../dsh-immune-system/dist/core/hygiene.js';

const HOME = os.homedir();
const DBS = [
  {
    host: 'zcode',
    path: path.join(HOME, '.zcode', 'cli', 'plugins', 'data', 'dsh-immune-system@dev-dsh-plugin-immune', 'immune.sqlite'),
  },
  {
    host: 'antigravity',
    path: path.join(HOME, '.gemini', 'config', '.dsh', 'immune.sqlite'),
  },
  {
    host: 'dsh',
    path: path.join(HOME, '.dsh', 'immune.sqlite'),
  },
];

const SESSION_ROOTS = [
  { host: 'zcode-v2', dir: path.join(HOME, '.zcode', 'v2') },
  { host: 'zcode-rollout', dir: path.join(HOME, '.zcode', 'cli', 'rollout') },
  { host: 'dsh-sessions', dir: path.join(HOME, '.dsh', 'sessions') },
  { host: 'codex-sessions', dir: path.join(HOME, '.codex', 'sessions') },
  { host: 'codex-archived', dir: path.join(HOME, '.codex', 'archived_sessions') },
  { host: 'claude-projects', dir: path.join(HOME, '.claude', 'projects') },
  { host: 'gemini-cli', dir: path.join(HOME, '.gemini', 'antigravity-cli') },
];

function cloneReadOnlyToMemory(dbPath) {
  const src = new DatabaseSync(dbPath, { readOnly: true });
  const mem = new DatabaseSync(':memory:');
  try {
    const tables = src
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'antibodies_fts%'")
      .all();
    for (const t of tables) {
      if (t.sql) mem.exec(t.sql);
    }
    const copyTable = (name) => {
      const exists = src.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if (!exists) return;
      const rows = src.prepare(`SELECT * FROM "${name}"`).all();
      if (rows.length === 0) return;
      const cols = Object.keys(rows[0]);
      const ph = cols.map(() => '?').join(',');
      const stmt = mem.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${ph})`);
      mem.exec('BEGIN');
      for (const r of rows) stmt.run(...cols.map((c) => r[c]));
      mem.exec('COMMIT');
    };
    for (const name of ['antibodies', 'meta', 'model_hits', 'delivery_receipts', 'guard_events', 'triage_events']) {
      copyTable(name);
    }
  } finally {
    src.close();
  }
  return mem;
}

function measureDir(dir) {
  if (!fs.existsSync(dir)) return { exists: false, files: 0, mb: 0 };
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files += 1;
        } catch {}
      }
    }
  }
  return { exists: true, files, mb: Number((bytes / (1024 * 1024)).toFixed(1)) };
}

console.log('=== REAL MULTI-HOST IMMUNE DB AUDIT (READ-ONLY) ===');
let totalActiveHits = 0;
let totalCleanHits = 0;
const modelSet = new Set();

for (const entry of DBS) {
  if (!fs.existsSync(entry.path)) {
    console.log(`[${entry.host}] missing: ${entry.path}`);
    continue;
  }
  const mem = cloneReadOnlyToMemory(entry.path);
  const hasAb = mem.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='antibodies'").get();
  if (!hasAb) {
    console.log(`[${entry.host}] empty / uninitialized`);
    mem.close();
    continue;
  }
  const activeRows = mem.prepare("SELECT * FROM antibodies WHERE status='active'").all();
  let hits = 0;
  let garbageHits = 0;
  let scopeWildcard = 0;
  for (const r of activeRows) {
    const h = Number(r.hit_count ?? 0);
    hits += h;
    if ((r.project_scope ?? '*') === '*') scopeWildcard += 1;
    const verdict = classifyRuleQuality({
      trigger_pattern: String(r.trigger_pattern ?? ''),
      symptom: String(r.symptom ?? ''),
      prescription: String(r.prescription ?? ''),
      tool_name: r.tool_name ? String(r.tool_name) : null,
      repair_path: [],
      prescription_source: String(r.prescription_source ?? ''),
      origin: String(r.origin ?? ''),
      hit_count: h,
      fail_count: Number(r.fail_count ?? 0),
    });
    if (verdict.grade === 'quarantined') garbageHits += h;
  }
  const report = repairLibraryHygiene(mem, { dryRun: true });
  const guardCnt = mem.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_events'").get()
    ? mem.prepare('SELECT COUNT(*) AS n FROM guard_events').get().n
    : 0;
  const hasModels = mem.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_hits'").get();
  let hostModels = 0;
  if (hasModels) {
    const mrows = mem.prepare('SELECT DISTINCT model FROM model_hits').all();
    hostModels = mrows.length;
    for (const m of mrows) modelSet.add(m.model);
  }
  totalActiveHits += hits;
  totalCleanHits += hits - garbageHits;
  const gPct = hits > 0 ? ((100 * garbageHits) / hits).toFixed(1) : '0.0';
  console.log(
    `[${entry.host}] active=${activeRows.length} hits=${hits} junkHits=${garbageHits} (${gPct}%) wildcardScope=${scopeWildcard}/${activeRows.length} models=${hostModels} guardEvents=${guardCnt} | hygieneDryRun: q=${report.quarantined} scoped=${report.scoped} restored=${report.restored}`,
  );
  mem.close();
}

const snr = totalActiveHits > 0 ? ((100 * totalCleanHits) / totalActiveHits).toFixed(1) : '100.0';
console.log(`TOTAL activeHits=${totalActiveHits} cleanHits=${totalCleanHits} SNR=${snr}% uniqueModels=${modelSet.size}`);

console.log('\n=== LOCAL SESSION CORPUS FOOTPRINT ===');
for (const root of SESSION_ROOTS) {
  const m = measureDir(root.dir);
  if (!m.exists) continue;
  console.log(`  ${root.host.padEnd(18)} files=${String(m.files).padStart(6)} size=${String(m.mb).padStart(7)} MB`);
}
