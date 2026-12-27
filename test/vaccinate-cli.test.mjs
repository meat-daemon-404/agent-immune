import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyVaccineLockfile } from '../dsh-immune-system/dist/core/vaccine.js';

const cli = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/cli.js', import.meta.url));

function withWorkspace(run) {
  const root = mkdtempSync(join(tmpdir(), 'immune-vaccinate-cli-'));
  const home = join(root, 'home');
  const ws = join(root, 'workspace');
  const defaultLock = join(ws, '.immune', 'vaccine.lock.json');
  const explicitLock = join(ws, 'explicit lock.json');
  const db = join(root, 'test.sqlite');
  mkdirSync(home);
  mkdirSync(ws);
  writeFileSync(join(ws, 'package.json'), '{"name":"fixture"}\n');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot, // required by some Windows processes
    HOME: home, USERPROFILE: home,
    IMMUNE_DB_PATH: db,
    IMMUNE_SHARED_DB_PATH: join(root, 'shared.sqlite'),
    IMMUNE_GLOBAL_LIBRARY: '0',
    NODE_NO_WARNINGS: '1',
  };
  try {
    run({
      ws, defaultLock, explicitLock, db,
      runCli: (...args) => spawnSync(process.execPath, [cli, 'vaccinate', ...args], {
        cwd: ws, env, encoding: 'utf8', timeout: 10_000,
      }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function snapshot(path) {
  if (!existsSync(path)) return null;
  const { mtimeMs, ino } = statSync(path);
  return { bytes: readFileSync(path), mtimeMs, ino };
}

test('vaccinate rejects malformed or unknown options before touching lockfiles or SQLite', () => {
  const invalid = [
    ['--lockfile'], ['--lockfile='], ['--lockfile', ''], ['--lockfile=  '],
    ['--lockfile', '   '], ['--lockfile', '--json'], ['--lockfile', '--'],
    ['--lockfil', 'explicit lock.json'], ['explicit lock.json'], ['--json=false'],
    ['--lockfile', 'explicit lock.json', '--lockfile='], ['--', 'extra'],
  ];
  for (const mode of [[], ['--apply', '--refresh'], ['--check']]) {
    for (const existing of [false, true]) {
      withWorkspace(({ defaultLock, explicitLock, db, runCli }) => {
        if (existing) {
          mkdirSync(resolve(defaultLock, '..'), { recursive: true });
          for (const path of [defaultLock, explicitLock]) {
            writeFileSync(path, 'local fixture bytes\r\n');
            utimesSync(path, 600, 600);
          }
        }
        const original = [defaultLock, explicitLock, db].map(snapshot);
        for (const args of invalid) {
          const label = JSON.stringify([...mode, ...args]);
          const result = runCli(...mode, ...args);
          assert.equal(result.status, 2, label);
          assert.match(result.stderr, /vaccinate: unsupported or invalid option/);
          assert.equal(result.stdout, '');
          assert.deepEqual([defaultLock, explicitLock, db].map(snapshot), original, label);
        }
      });
    }
  }
});

test('vaccinate keeps default and explicit paths, check/apply/refresh, and output mode precedence', () => {
  withWorkspace(({ ws, defaultLock, explicitLock, db, runCli }) => {
    const ok = (...args) => {
      const r = runCli(...args);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };

    assert.match(ok('--help'), /vaccinate/);
    assert.equal(existsSync(db), false);
    assert.equal(existsSync(defaultLock), false);

    assert.equal(runCli('--check').status, 2);
    assert.equal(existsSync(defaultLock), false);
    const defaultResult = JSON.parse(ok('--json'));
    assert.equal(defaultResult.lockfilePath, defaultLock);
    assert.equal(verifyVaccineLockfile(readFileSync(defaultLock, 'utf8')).valid, true);
    const original = snapshot(defaultLock);
    assert.equal(JSON.parse(ok('--check', '--json')).valid, true);
    assert.deepEqual(snapshot(defaultLock), original);
    const terminal = ok('--lockfile=explicit lock.json');
    assert.ok(terminal.length > 0);
    const markdown = ok('--lockfile=explicit lock.json', '--markdown');
    assert.match(markdown, /#/);

    const created = JSON.parse(ok('--lockfile', 'explicit lock.json', '--json', '--markdown', '--'));
    assert.equal(created.lockfilePath, explicitLock);
    assert.deepEqual(created.lockfile, defaultResult.lockfile);
    const explicit = snapshot(explicitLock);
    assert.equal(JSON.parse(ok('--lockfile=explicit lock.json', '--apply', '--json')).lockfilePath, explicitLock);
    assert.deepEqual(snapshot(explicitLock), explicit);
    // Both --check and --apply were historically accepted; check takes precedence.
    assert.equal(JSON.parse(ok('--lockfile=explicit lock.json', '--apply', '--check', '--json')).mode, 'check');
    assert.deepEqual(snapshot(explicitLock), explicit);
    // Preserve the first path in an invocation with repeated well-formed path flags.
    const checked = JSON.parse(ok('--lockfile', 'explicit lock.json', '--lockfile=second.json', '--check', '--json'));
    assert.equal(checked.file, explicitLock);
    assert.equal(existsSync(join(ws, 'second.json')), false);

    writeFileSync(explicitLock, 'not a verified lockfile');
    assert.equal(runCli('--lockfile=explicit lock.json', '--apply', '--json').status, 1);
    assert.equal(readFileSync(explicitLock, 'utf8'), 'not a verified lockfile');
    const refreshed = JSON.parse(ok('--lockfile=explicit lock.json', '--apply', '--refresh', '--json'));
    assert.equal(refreshed.lockfilePath, explicitLock);
    assert.equal(verifyVaccineLockfile(readFileSync(explicitLock, 'utf8')).valid, true);
    assert.deepEqual(snapshot(defaultLock), original);
  });
});
