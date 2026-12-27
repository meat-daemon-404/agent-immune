import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { startUiServer } from '../dsh-immune-system/dist/core/ui/server.js';
import { ImmuneStore } from '../dsh-immune-system/dist/core/store/index.js';

/** Seed a database and start the dashboard on an OS-assigned port. */
async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'immune-ui-'));
  const dbPath = join(dir, 'immune.sqlite');
  const seed = new ImmuneStore({ dbPath });
  seed.insert({ trigger_pattern: 'vite.config.ts loadEnv', symptom: '读不到变量', prescription: '用 loadEnv' });
  seed.insert({ trigger_pattern: 'npm run build', symptom: 'missing script', prescription: '用 pnpm build' });
  seed.close();

  const handle = await startUiServer({ dbPath, port: 0 });
  const html = await (await fetch(handle.url)).text();
  const token = /var TOKEN = "([a-f0-9]+)"/.exec(html)?.[1];

  t.after(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { handle, html, token, dbPath };
}

const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('the dashboard serves a self-contained page on loopback', async (t) => {
  const { handle, html } = await boot(t);

  assert.ok(handle.url.startsWith('http://127.0.0.1:'), 'must never bind a public interface');
  assert.match(html, /免疫系统|Immune System/);
  // Nothing external: an offline machine and a hostile CDN both stay irrelevant.
  assert.doesNotMatch(html.replace(/127\.0\.0\.1/g, ''), /https?:\/\//);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
});

test('the dashboard shows the effective distill budget and the API reports it', async (t) => {
  const previous = process.env.IMMUNE_DISTILL_BUDGET_MS;
  process.env.IMMUNE_DISTILL_BUDGET_MS = '12000';
  try {
    const { handle, html, token } = await boot(t);
    // Rendered as a KPI on the page (12 s, not 12000 ms).
    assert.match(html, /蒸馏预算|Distill budget/i);
    assert.match(html, /12 s/);
    // And exposed to the client so a session override is visible.
    const list = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
    assert.equal(list.budgetMs, 12000);
  } finally {
    if (previous === undefined) delete process.env.IMMUNE_DISTILL_BUDGET_MS;
    else process.env.IMMUNE_DISTILL_BUDGET_MS = previous;
  }
});

test('the API refuses requests without the per-run token', async (t) => {
  const { handle, token } = await boot(t);

  assert.equal((await fetch(`${handle.url}api/list`)).status, 403);
  assert.equal((await fetch(`${handle.url}api/list?t=${'0'.repeat(token.length)}`)).status, 403);
  assert.equal((await fetch(`${handle.url}api/list?t=${token}`)).status, 200);
});

test('listing and search read without inflating hit counts', async (t) => {
  const { handle, token } = await boot(t);

  const list = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  assert.equal(list.antibodies.length, 2);
  assert.equal(list.stats.active, 2);

  const found = await (
    await fetch(`${handle.url}api/list?t=${token}&q=${encodeURIComponent('vite')}`)
  ).json();
  assert.equal(found.antibodies.length, 1);
  assert.equal(
    found.antibodies[0].hit_count,
    0,
    'browsing is not injection: counts must stay untouched',
  );
});

test('mutations validate input and stay within three operations', async (t) => {
  const { handle, token } = await boot(t);
  const list = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  const id = list.antibodies[0].id;

  assert.equal((await post(`${handle.url}api/action?t=${token}`, { op: 'explode', id })).status, 400);
  assert.equal((await post(`${handle.url}api/action?t=${token}`, { op: 'delete', id: -1 })).status, 400);
  assert.equal((await post(`${handle.url}api/action?t=${token}`, { op: 'delete' })).status, 400);

  const retired = await (await post(`${handle.url}api/action?t=${token}`, { op: 'retire', id })).json();
  assert.equal(retired.ok, true);
  const afterRetire = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  assert.equal(afterRetire.stats.retired, 1);

  const restored = await (await post(`${handle.url}api/action?t=${token}`, { op: 'restore', id })).json();
  assert.equal(restored.ok, true);

  const deleted = await (await post(`${handle.url}api/action?t=${token}`, { op: 'delete', id })).json();
  assert.equal(deleted.ok, true);
  const afterDelete = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  assert.equal(afterDelete.antibodies.length, 1);
});

test('the dashboard exports and imports library snapshots behind the token', async (t) => {
  const { handle, token, dbPath } = await boot(t);
  // The markdown export lists proven rules only; prove one through the DB.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE antibodies SET hit_count = 5 WHERE trigger_pattern = ?').run(
    'vite.config.ts loadEnv',
  );
  db.close();

  const noToken = await fetch(`${handle.url}api/export`);
  assert.equal(noToken.status, 403, 'export is token-gated like every /api path');

  const md = await fetch(`${handle.url}api/export?format=md&t=${token}`);
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-disposition') ?? '', /immune-library\.md/);
  const mdBody = await md.text();
  assert.match(mdBody, /loadEnv/, 'proven rules appear in the markdown export');

  const json = await fetch(`${handle.url}api/export?format=json&t=${token}`);
  const snapshot = await json.json();
  assert.equal(snapshot.format, 'dsh-immune-library');
  assert.equal(snapshot.count, 2);

  // Round-trip: importing your own snapshot merges without duplicates.
  const again = await (
    await fetch(`${handle.url}api/import?t=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(snapshot),
    })
  ).json();
  assert.equal(again.ok, true);
  assert.equal(again.added, 0, 'self-import merges');
  const list = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  assert.equal(list.antibodies.length, 2, 'no duplicates after the round-trip');
});

test('the API exposes the value and model counters for the KPI row', async (t) => {
  const { handle, token, html, dbPath } = await boot(t);
  assert.match(html, /注入后未失败/, 'the held-up card ships with the page');

  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.prepare('UPDATE antibodies SET hit_count = 5, fail_count = 2').run();
  raw.close();

  const state = await (await fetch(`${handle.url}api/list?t=${token}`)).json();
  for (const key of ['suppressedRepeats', 'fails', 'llmDistilled', 'llmFallbacks', 'dbBytes']) {
    assert.equal(typeof state.stats[key], 'number', `${key} must be a number in the payload`);
  }
  assert.equal(state.stats.hits, 10, 'two rules delivered five times each');
  assert.equal(state.stats.fails, 4, 'two rules penalised twice each');
  assert.equal(state.stats.llmDistilled, 0, 'no model ran in a fresh library');
  assert.equal(state.stats.llmFallbacks, 0);
  assert.ok(Array.isArray(state.stats.byModel), 'the per-model strip has data to render');
  assert.equal(typeof state.stats.crossModelRules, 'number');
});

test('3.3 the evolution strip renders from data the store can prove', async (t) => {
  const { handle, html, dbPath } = await boot(t);
  assert.match(html, /class="evo"/, 'the strip is server-rendered on the page');
  assert.match(html, /进化曲线/, 'the strip carries the title');

  const { evolutionStats } = await import('../dsh-immune-system/dist/core/ui/query.js');
  const { ImmuneStore: S } = await import('../dsh-immune-system/dist/core/store/index.js');
  const s = new S({ dbPath });
  const evo = evolutionStats(s);
  assert.equal(evo.newRules.length, 8, 'eight weekly buckets');
  assert.equal(evo.newRules.reduce((a, b) => a + b, 0), 2, 'both seeded rules are in the current week');
  assert.equal(evo.lineage, 0);
  assert.equal(evo.detours, 0);
  s.close();
});

test('3.3 evolution counts all completed jobs in its eight elapsed weeks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'immune-evolution-'));
  const dbPath = join(dir, 'immune.sqlite');
  const s = new ImmuneStore({ dbPath });
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { DatabaseSync } = await import('node:sqlite');
  const { evolutionStats } = await import('../dsh-immune-system/dist/core/ui/query.js');
  const now = Date.UTC(2026, 10, 1, 9, 30);
  const week = 7 * 24 * 60 * 60 * 1000;
  const raw = new DatabaseSync(dbPath);
  try {
    const insert = raw.prepare(
      `INSERT INTO distill_jobs
         (tool_name, failure_trace, success_trace, status, created_at, updated_at)
       VALUES ('fixture', 'synthetic', 'synthetic', ?, ?, ?)`,
    );
    raw.exec('BEGIN');
    for (let age = 0; age <= 8; age += 1) {
      const edge = now - age * week;
      for (const delta of [-1, 0, 1]) {
        insert.run('done', edge + delta, now);
        insert.run('skipped', edge + delta, now);
        insert.run('failed', edge + delta, now);
      }
    }
    // A fractional stored timestamp just inside the oldest boundary belongs
    // in that bucket; future, non-finite and malformed times are not evidence.
    insert.run('done', now - 8 * week + 0.5, now);
    insert.run('done', now + 0.5, now);
    insert.run('done', Number.POSITIVE_INFINITY, now);
    insert.run('done', 'invalid-created-at', now);
    for (let i = 0; i < 530; i += 1) {
      insert.run('done', now - 4 * week, now + week);
    }
    // More than the old sample cap, newer than older completed jobs in the window.
    for (let i = 0; i < 520; i += 1) {
      insert.run('pending', now, now);
    }
    raw.exec('COMMIT');
  } finally {
    raw.close();
  }
  assert.equal(s.listJobs(500).length, 500, 'the recent-jobs API retains its limit');
  assert.ok(s.listJobs(500).filter((job) => job.status === 'pending').length > 490);
  const evo = evolutionStats(s, now);
  assert.deepEqual(evo.episodes, [4, 3, 3, 533, 3, 3, 3, 3]);
  assert.deepEqual(evo.newRules, Array(8).fill(0));
  assert.deepEqual(s.completedJobWeeks(now), evo.episodes);
  // The internal entry point exposes no caller-controlled bucket sizes or counts.
  assert.deepEqual(s.completedJobWeeks(now, 1, 1e12), evo.episodes);
});

test('shared view filters by query and oversized bodies return 413', async (t) => {
  const { handle, token, dbPath } = await boot(t);
  const { ImmuneStore: S } = await import('../dsh-immune-system/dist/core/store/index.js');
  const s = new S({ dbPath });
  s.insertShared(
    {
      trigger_pattern: 'pnpm peer dependency',
      symptom: 'install conflict',
      prescription: 'use pnpm install --no-frozen-lockfile',
    },
    { generic: true },
  );
  s.insertShared(
    {
      trigger_pattern: 'docker mount permission',
      symptom: 'container EACCES',
      prescription: 'pass user uid gid to container',
    },
    { generic: true },
  );
  s.close();

  const allShared = await (await fetch(`${handle.url}api/shared?t=${token}`)).json();
  assert.equal(allShared.antibodies.length, 2);

  const filtered = await (
    await fetch(`${handle.url}api/shared?t=${token}&q=${encodeURIComponent('docker')}`)
  ).json();
  assert.equal(filtered.antibodies.length, 1);
  assert.match(filtered.antibodies[0].trigger_pattern, /docker/);

  const huge = await fetch(`${handle.url}api/action?t=${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'retire', id: 1, pad: 'x'.repeat(6000) }),
  });
  assert.equal(huge.status, 413);
});

test('dashboard masks OS usernames in rendered HTML and blocks unsafe exports with 422', async (t) => {
  const { renderPage } = await import('../dsh-immune-system/dist/core/ui/page.js');
  const html = renderPage({
    token: 'tok',
    locale: 'en',
    dbPath: 'C:\\Users\\alice_private\\.zcode\\immune.sqlite',
    budgetMs: 12000,
  });
  assert.doesNotMatch(html, /alice_private/, 'header badge must mask OS username');
  assert.match(html, /C:\\Users\\&lt;user&gt;\\\.zcode\\immune\.sqlite/);

  const { handle, token, dbPath } = await boot(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.prepare(
    'UPDATE antibodies SET hit_count = 5, trigger_pattern = ? WHERE trigger_pattern = ?',
  ).run('Edit C:\\Users\\alice_private\\secret.ts', 'vite.config.ts loadEnv');
  db.close();

  const md = await fetch(`${handle.url}api/export?format=md&t=${token}`);
  assert.equal(md.status, 422);
  const mdJson = await md.json();
  assert.equal(mdJson.violations[0].kind, 'machine-path');

  const json = await fetch(`${handle.url}api/export?format=json&t=${token}`);
  assert.equal(json.status, 422);
  const jsonErr = await json.json();
  assert.equal(jsonErr.violations[0].kind, 'machine-path');
});
