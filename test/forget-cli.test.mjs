import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ImmuneStore } from '../dsh-immune-system/dist/core/store/index.js';

const cli = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/cli.js', import.meta.url));

function withFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'immune-forget-cli-'));
  const dbPath = join(dir, 'fixture.sqlite');
  try {
    const run = (...args) => {
      const result = spawnSync(process.execPath, [cli, 'forget', ...args], {
        cwd: dir, encoding: 'utf8', timeout: 10000, windowsHide: true,
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
          HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
          TEMP: dir, TMP: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir,
          IMMUNE_DIR: dir, IMMUNE_DB_PATH: dbPath, IMMUNE_GLOBAL_LIBRARY: '0',
          IMMUNE_HOST_DB: join(dir, 'absent-host.sqlite'),
          GIT_CONFIG_GLOBAL: join(dir, 'absent-git-config'), GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C.UTF-8',
        },
      });
      assert.ifError(result.error);
      return result;
    };
    const seed = () => {
      const store = new ImmuneStore({ dbPath });
      const ids = [];
      for (const name of ['first', 'second', 'third']) {
        const id = store.insert({
          trigger_pattern: 'fixture ' + name, symptom: 'synthetic ' + name,
          prescription: 'synthetic instruction ' + name,
        });
        assert.ok(id !== null);
        ids.push(id);
      }
      store.close();
      const db = new DatabaseSync(dbPath);
      try {
        const now = Date.now();
        db.prepare('UPDATE antibodies SET created_at = ? WHERE id = ?')
          .run(now - 20 * 24 * 60 * 60 * 1000, ids[0]);
        db.prepare('UPDATE antibodies SET created_at = ? WHERE id = ?')
          .run(now - 19 * 24 * 60 * 60 * 1000, ids[1]);
        db.prepare('UPDATE antibodies SET created_at = ? WHERE id = ?')
          .run(now, ids[2]);
      } finally { db.close(); }
      return ids;
    };
    const rows = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { return db.prepare('SELECT id, status FROM antibodies ORDER BY id').all().map(row => [row.id, row.status]); }
      finally { db.close(); }
    };
    fn({ run, seed, rows, dir, dbPath });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const malformed = [
  [], [''], [' '], [' 1'], ['1 '], ['1\n'], ['1\r\n'], ['1\t'], ['0'], ['-1'], ['0x1'], ['1e0'], ['1.0'], ['+1'],
  ['NaN'], ['Infinity'], ['9007199254740992'],
  ['1', '2'], ['1', '--purge'], ['1', '--prune'], ['1', '--last'],
  ['--last', '--prune'], ['--prune', '--purge'], ['--purge', '--last'],
  ['--last', '--last'], ['--purge', 'typo'], ['--unknown'], ['--purge=true'],
];

test('ambiguous or non-decimal forget requests do not create a fresh store', () => {
  for (const args of malformed) withFixture(({ run, dir }) => {
    const result = run(...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /usage: immune forget/);
    assert.equal(result.stdout, '');
    assert.deepEqual(readdirSync(dir), []);
  });
});

test('malformed forget requests leave existing synthetic rules and database bytes intact', () => {
  for (const args of malformed) withFixture(({ run, seed, rows, dbPath }) => {
    seed();
    const expected = rows();
    const before = readFileSync(dbPath);
    const beforeStat = statSync(dbPath, { bigint: true });
    const result = run(...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.deepEqual(rows(), expected, JSON.stringify(args));
    assert.deepEqual(readFileSync(dbPath), before, JSON.stringify(args));
    const after = statSync(dbPath, { bigint: true });
    assert.equal(after.mtimeNs, beforeStat.mtimeNs);
    assert.equal(after.ino, beforeStat.ino);
  });
});

test('each documented single forget operation retains its original scope', () => {
  for (const action of ['id', 'padded-id', 'missing-id', '--last', '--prune', '--purge']) {
    withFixture(({ run, seed, rows }) => {
      const [first, second, third] = seed();
      const original = [[first, 'active'], [second, 'active'], [third, 'active']];
      const arg = action === 'id' ? String(second)
        : action === 'padded-id' ? '000' + second
        : action === 'missing-id' ? String(third + 1) : action;
      const result = run(arg);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.trim());
      const expected = action === 'id' || action === 'padded-id' ? [original[0], original[2]]
        : action === '--last' ? original.slice(0, 2)
        : action === '--prune' ? [[first, 'retired'], [second, 'retired'], original[2]]
        : action === '--purge' ? [original[2]]
        : original;
      assert.deepEqual(rows(), expected, action);
    });
  }
  withFixture(({ run, dbPath }) => {
    const help = run('--help');
    assert.equal(help.status, 0);
    assert.match(help.stdout, /immune forget <id>/);
    assert.equal(existsSync(dbPath), false);
  });
});
