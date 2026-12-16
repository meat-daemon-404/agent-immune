import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/cli.js', import.meta.url));

function withFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'immune-sync-doc-cli-'));
  try {
    mkdirSync(join(dir, '.git'));
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function launch(dir, command, args) {
  const result = spawnSync(command, args, {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      TEMP: dir,
      TMP: dir,
      TMPDIR: dir,
      XDG_CONFIG_HOME: dir,
      IMMUNE_DIR: dir,
      IMMUNE_DB_PATH: join(dir, 'fixture.sqlite'),
      IMMUNE_HOST_DB: join(dir, 'synthetic-host.sqlite'),
      GIT_CONFIG_GLOBAL: join(dir, 'absent-git-config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: '',
      LC_ALL: 'C.UTF-8',
    },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}

const run = (dir, ...args) => launch(dir, process.execPath, [cli, ...args]);

test('sync-doc refuses unsupported or incomplete options before opening the store or editing notes', () => {
  const invalid = [
    ['--dry-run'], ['--dry-run=true'], ['--json'], ['--all'], ['notes.md'],
    ['--out'], ['--out='], ['--out= '], ['--out', '--min-hits', '2'],
    ['--min-hits'], ['--min-hits='], ['--min-hits=-1'],
    ['--min-hits=Infinity'], ['--min-hits', 'not-a-number'],
    ['--', '--dry-run'], ['--out=notes.md', '--dry-run'],
  ];
  for (const args of invalid) {
    withFixture((dir) => {
      const file = join(dir, 'AGENTS.md');
      const original = '# Synthetic handwritten notes\n';
      writeFileSync(file, original);
      const before = statSync(file, { bigint: true });
      const result = run(dir, 'sync-doc', ...args);
      assert.equal(result.status, 2, args.join(' '));
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^sync-doc: unsupported or invalid option\. Usage:/);
      assert.equal(readFileSync(file, 'utf8'), original);
      const after = statSync(file, { bigint: true });
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.ino, before.ino);
      assert.deepEqual(readdirSync(dir).sort(), ['.git', 'AGENTS.md']);
    });
  }
});

test('sync-doc retains default, explicit and help paths', () => {
  withFixture((dir) => {
    const help = run(dir, 'sync-doc', '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /immune sync-doc \[--out <file>\] \[--min-hits <n>\]/);
    assert.deepEqual(readdirSync(dir), ['.git']);
    const file = join(dir, 'AGENTS.md');
    writeFileSync(file, '# Still here\n');
    const explicit = run(dir, 'sync-doc', '--out=notes 文档.md', '--min-hits', '0');
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /0 rule\(s\) written \(section created\)/);
    assert.equal(readFileSync(file, 'utf8'), '# Still here\n');
    assert.match(readFileSync(join(dir, 'notes 文档.md'), 'utf8'), /<!-- immune:generated start -->/);
    const normal = run(dir, 'sync-doc');
    assert.equal(normal.status, 0, normal.stderr);
    assert.match(normal.stdout, /0 rule\(s\) written \(appended\)/);
    assert.match(readFileSync(file, 'utf8'), /^# Still here\n\n<!-- immune:generated start -->/);
  });
});

test('shell generators advertise only sync-doc options, not the generic dry-run fallback', () => {
  for (const shell of ['bash', 'zsh', 'fish', 'powershell', 'pwsh']) {
    withFixture((dir) => {
      const result = run(dir, 'completions', shell);
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.split('\n');
      const branch = lines.filter((line) => /(?:^\s*sync-doc\)|__fish_seen_subcommand_from sync-doc)/.test(line));
      const power = lines.findIndex((line) => /\$tokens\[1\] -eq "sync-doc"/.test(line));
      if (power !== -1) branch.push(lines[power + 1]);
      assert.ok(branch.length, shell);
      const options = branch.join('\n');
      for (const name of ['out', 'min-hits', 'help']) {
        const option = shell === 'fish' ? '-l ' + name : '--' + name;
        assert.ok(options.includes(option), shell + ': ' + option);
      }
      assert.doesNotMatch(options, /--(?:dry-run|json|all)\b/);
    });
  }
});

test('actual Bash completion matches sync-doc prefixes for both command names', { skip: process.platform === 'win32' }, () => {
  withFixture((dir) => {
    const result = run(dir, 'completions', 'bash');
    assert.equal(result.status, 0, result.stderr);
    const generated = join(dir, 'completion.bash');
    writeFileSync(generated, result.stdout);
    for (const bin of ['immune', 'dsh-immune-system']) {
      for (const [prefix, expected] of [['--d', ''], ['--ou', '--out\n'], ['--min', '--min-hits\n']]) {
        const completed = launch(dir, 'bash', ['--noprofile', '--norc', '-c', [
          'source "$1"',
          'COMP_WORDS=("$2" sync-doc "$3")',
          'COMP_CWORD=2',
          '_immune_completions',
          'for option in "${COMPREPLY[@]}"; do printf "%s\\n" "$option"; done',
        ].join('\n'), '_', generated, bin, prefix]);
        assert.equal(completed.status, 0, completed.stderr);
        assert.equal(completed.stdout, expected, bin + ': ' + prefix);
      }
    }
  });
});
