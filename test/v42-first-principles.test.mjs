import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  HYGIENE_POLICY_VERSION,
  classifyRuleQuality,
} from '../dsh-immune-system/dist/core/hygiene.js';
import {
  HYGIENE_POLICY_META_KEY,
  openDatabase,
} from '../dsh-immune-system/dist/core/store/open.js';
import {
  RULES_EPOCH_META_KEY,
  effectiveReliabilityFactor,
  findMatches,
  insertAntibody,
  removeAntibody,
  shouldRetire,
  wilsonLowerBound,
} from '../dsh-immune-system/dist/core/store/antibodies.js';
import { rerank } from '../dsh-immune-system/dist/core/store/rerank.js';
import { ImmuneStore } from '../dsh-immune-system/dist/core/store/index.js';

test('v4.2 hygiene quarantines chat fragments and self-noise dumps while keeping real advice', () => {
  const chat = classifyRuleQuality({
    trigger_pattern: 'Edit HTTP503 app.dat config.json',
    symptom: 'HTTP 503',
    prescription: '你看能不能再多搞几个节点，我可以多注册几个CF账号',
    tool_name: 'Edit',
    repair_path: [],
    prescription_source: '',
    origin: '',
  });
  assert.equal(chat.grade, 'quarantined');

  const selfNoise = classifyRuleQuality({
    trigger_pattern: 'Bash grep peek antibodies.ts core.test.mjs',
    symptom: 'grep returned 0',
    prescription: 'check line number in antibodies.ts',
    tool_name: 'Bash',
    repair_path: [],
    prescription_source: '',
    origin: '',
  });
  assert.equal(selfNoise.grade, 'quarantined');

  const realAdvice = classifyRuleQuality({
    trigger_pattern: 'ESM __dirname ReferenceError import.meta.url',
    symptom: 'ReferenceError: __dirname is not defined in ES module scope',
    prescription: '用 dirname(fileURLToPath(import.meta.url)) 代替 __dirname',
    tool_name: 'Bash',
    repair_path: [],
    prescription_source: 'llm',
    origin: 'distill',
  });
  assert.notEqual(realAdvice.grade, 'quarantined');
});

test('v4.2 openDatabase runs hygiene policy migration once even when PRAGMA user_version == 4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'immune-v42-'));
  const dbPath = join(dir, 'immune.sqlite');
  try {
    // First open creates a v4 DB stamped with HYGIENE_POLICY_VERSION.
    let db = openDatabase(dbPath);
    db.prepare(
      `INSERT INTO antibodies (trigger_pattern, symptom, prescription, status, tool_name, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 'Edit', ?, ?)`,
    ).run(
      'Edit HTTP503 config.json',
      'HTTP 503',
      '你看能不能再多搞几个节点，我可以多注册几个CF账号',
      Date.now(),
      Date.now(),
    );
    db.prepare(
      `INSERT INTO antibodies (trigger_pattern, symptom, prescription, status, tool_name, prescription_source, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 'Bash', 'llm', ?, ?)`,
    ).run(
      'ESM __dirname ReferenceError',
      'ReferenceError: __dirname is not defined',
      '用 dirname(fileURLToPath(import.meta.url)) 代替 __dirname',
      Date.now(),
      Date.now(),
    );
    // Simulate legacy v4 DB that predates hygiene_policy_version = 2.
    db.prepare('DELETE FROM meta WHERE key = ?').run(HYGIENE_POLICY_META_KEY);
    db.close();

    // Re-opening must run repairLibraryHygiene ONCE and quarantine the chat dump.
    db = openDatabase(dbPath);
    const statuses = db.prepare('SELECT id, status FROM antibodies ORDER BY id ASC').all();
    assert.equal(statuses[0].status, 'quarantined');
    assert.equal(statuses[1].status, 'active');
    const stamped = db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(HYGIENE_POLICY_META_KEY)?.value;
    assert.equal(stamped, String(HYGIENE_POLICY_VERSION));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v4.2 Wilson lower bound and effectiveReliabilityFactor demote high-hit noisy rules without breaking legacy shouldRetire', () => {
  assert.equal(shouldRetire(2, 2), false);
  assert.equal(shouldRetire(3, 3), true);
  assert.equal(shouldRetire(12, 3), true);
  assert.equal(shouldRetire(13, 3), false);
  assert.equal(shouldRetire(516, 3), false);

  assert.ok(wilsonLowerBound(0, 100) === 0);
  assert.ok(wilsonLowerBound(20, 100) > wilsonLowerBound(2, 10));

  const cleanRel = effectiveReliabilityFactor(500, 0, 0);
  const noisyRel = effectiveReliabilityFactor(500, 30, 40);
  assert.equal(cleanRel, 1);
  assert.ok(noisyRel < cleanRel, `expected noisy ${noisyRel} < clean ${cleanRel}`);

  const baseRule = {
    trigger_pattern: 'CORS 跨域 Access-Control',
    symptom: 'CORS blocked',
    prescription: '检查 Access-Control-Allow-Origin',
    status: 'active',
    tool_name: 'Bash',
    repair_path: [],
    created_at: Date.now(),
    updated_at: Date.now(),
    prescription_source: 'llm',
    origin: '',
    parent_id: null,
    mutated_at: 0,
    env_fingerprint: '',
    probation_at: 0,
    retire_reason: '',
    project_scope: '*',
    quality_grade: 'advice',
    rubric_score: 85,
    root_cause: '',
    triage_bucket: '',
    promoted_at: 0,
  };
  const noisy = { ...baseRule, id: 1, hit_count: 100, fail_count: 25, ignored_count: 20 };
  const clean = { ...baseRule, id: 2, hit_count: 60, fail_count: 0, ignored_count: 0 };
  const ranked = rerank([noisy, clean], { query: 'CORS 跨域' });
  assert.equal(ranked[0].id, 2, 'clean rule must outrank noisy inflated-hit rule');
});

test('v4.2 cjk_bigrams inverted index accelerates 2-char CJK lookup and tracks insert/delete/epoch', () => {
  const store = new ImmuneStore({ dbPath: ':memory:' });
  try {
    const id = insertAntibody(store.db, {
      trigger_pattern: '前端 跨域 请求失败',
      symptom: '浏览器拦截 跨域',
      prescription: '配置后端 CORS 响应头',
      tool_name: 'Bash',
      prescription_source: 'llm',
    });
    assert.ok(id);

    const indexed = store.db.prepare('SELECT COUNT(*) AS n FROM cjk_bigrams WHERE rule_id = ?').get(id).n;
    assert.ok(indexed >= 3, `expected indexed CJK bigrams, got ${indexed}`);

    const hits = findMatches(store.db, '为什么这里报跨域错', 3, '*');
    assert.equal(hits[0]?.id, id);

    const epochBefore = Number(
      store.db.prepare('SELECT value FROM meta WHERE key = ?').get(RULES_EPOCH_META_KEY)?.value ?? 0,
    );
    assert.ok(epochBefore >= 1);

    assert.equal(removeAntibody(store.db, id), true);
    const remaining = store.db.prepare('SELECT COUNT(*) AS n FROM cjk_bigrams WHERE rule_id = ?').get(id).n;
    assert.equal(remaining, 0);
    const epochAfter = Number(
      store.db.prepare('SELECT value FROM meta WHERE key = ?').get(RULES_EPOCH_META_KEY)?.value ?? 0,
    );
    assert.ok(epochAfter > epochBefore);
  } finally {
    store.close();
  }
});
