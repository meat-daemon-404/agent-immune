import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/cli.js', import.meta.url));
const start = '<!-- immune:generated start -->';
const end = '<!-- immune:generated end -->';
const note = 'Manual note that must not be lost.';
const output = 'project-notes.md';
const ticks = '\x60'.repeat(4);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'immune-doc-markers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.git'));
  const path = join(dir, output);
  const run = () => spawnSync(process.execPath, [cli, 'sync-doc', '--out', path], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      IMMUNE_DB_PATH: join(dir, 'immune.sqlite'),
      IMMUNE_HOST_DB: join(dir, 'unused-host.sqlite'),
      IMMUNE_SYNC_DOC: '',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { path, run };
}

test('sync-doc never rewrites an incomplete, duplicate, inline or fenced marker example', (t) => {
  const { path, run } = fixture(t);
  for (const markdown of [
    '# Notes\n' + start + '\n' + note + '\n',
    '# Notes\n' + end + '\n' + note + '\n',
    end + '\r\n' + note + '\r\n' + start + '\r\n',
    start + '\n' + note + '\n' + start + '\n' + end + '\n',
    start + '\n' + end + '\n' + note + '\n' + start + '\n' + end + '\n',
    'Inline ' + start + '\n' + note + '\n' + end + '\n',
    ticks + 'md\n' + start + '\n' + note + '\n' + end + '\n' + ticks + '\n',
    '~~~markdown\n' + start + '\r\n' + note + '\r\n' + end + '\r\n~~~\r\n',
  ]) {
    writeFileSync(path, markdown, 'utf8');
    const written = statSync(path, { bigint: true });
    for (let i = 0; i < 2; i++) {
      const result = run();
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.match(result.stderr, /incomplete or ambiguous immune:generated markers/);
      assert.equal(readFileSync(path, 'utf8'), markdown);
      assert.equal(statSync(path, { bigint: true }).mtimeNs, written.mtimeNs);
    }
  }
});

test('sync-doc still creates a section and replaces a single real section after a closed fence', (t) => {
  const { path, run } = fixture(t);
  const prefix = '# Notes\r\n' + ticks + 'text\r\n' + note + '\r\n' + ticks + '\r\n\r\n';
  writeFileSync(path, prefix, 'utf8');
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(path, 'utf8').split(start).length, 2);
  const suffix = '\r\nKeep this other note, too.\r\n';
  const manual = prefix + start + '\r\nstale generated text\r\n' + end + suffix;
  writeFileSync(path, manual, 'utf8');
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const edited = readFileSync(path, 'utf8');
  assert.ok(edited.startsWith(prefix));
  assert.ok(edited.endsWith(suffix));
  assert.doesNotMatch(edited, /stale generated text/);
  assert.equal(edited.split(start).length, 2);
});
