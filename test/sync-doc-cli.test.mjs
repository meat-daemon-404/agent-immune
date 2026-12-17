import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncDoc } from '../dsh-immune-system/dist/core/sync-doc.js';
import { ImmuneStore } from '../dsh-immune-system/dist/core/store/index.js';

const cli = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/cli.js', import.meta.url));
const stop = fileURLToPath(new URL('../dsh-immune-system/dist/zcode/src/hooks/stop.js', import.meta.url));

function withFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'immune-sync-doc-cli-'));
  try {
    mkdirSync(join(dir, '.git'));
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function launch(dir, command, args, options = {}) {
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
      ...options.env,
    },
    input: options.input,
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

test('turn-end sync defaults to three hits but honors an explicit zero', () => {
  for (const minimum of [undefined, '', ' \t ', '0', '3']) {
    withFixture((dir) => {
      const file = join(dir, 'AGENTS.md');
      writeFileSync(file, '# Synthetic notebook\n');
      const store = new ImmuneStore({ dbPath: join(dir, 'fixture.sqlite') });
      try {
        for (const [hits, trigger, symptom, prescription] of [
          [1, 'check printed date', 'A calendar date changed', 'Read the printed calendar before choosing a date.'],
          [3, 'state axis units', 'A chart unit is missing', 'Write the unit of measurement next to each axis.'],
        ]) {
          const id = store.insert({ trigger_pattern: trigger, symptom, prescription, tool_name: 'Read' });
          assert.ok(id);
          store.db.prepare('UPDATE antibodies SET hit_count = ? WHERE id = ?').run(hits, id);
        }
      } finally {
        store.close();
      }
      const result = launch(dir, process.execPath, [stop], {
        input: '{"session_id":"fixture-autosync-threshold"}',
        env: {
          IMMUNE_SYNC_DOC: '1',
          ...(minimum === undefined ? {} : { IMMUNE_SYNC_DOC_MIN_HITS: minimum }),
          ZCODE_PROJECT_DIR: dir,
          IMMUNE_TEAM_SYNC: 'off',
          IMMUNE_SLEEP_CONSOLIDATE: 'off',
          IMMUNE_GLOBAL_LIBRARY: '0',
          NODE_NO_WARNINGS: '1',
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const text = readFileSync(file, 'utf8');
      assert.match(text, /state axis units/);
      assert.equal(text.includes('check printed date'), minimum === '0', JSON.stringify(minimum));
    });
  }
});

test('shell generators advertise only sync-doc options, not the generic dry-run fallback', () => {
  for (const shell of ['bash', 'zsh', 'fish', 'powershell', 'pwsh']) {
    withFixture((dir) => {
      const result = run(dir, 'completions', shell);
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.split('\n');
      const branch = lines.filter((line) => /(?:^\s*sync-doc\)|__fish_seen_subcommand_from sync-doc)/.test(line));
      if (shell === 'zsh') {
        const block = result.stdout.match(/^\s*sync-doc\)([\s\S]*?);;/m);
        if (block) branch.push(block[1]);
      }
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

test('native Zsh Tab completes sync-doc flags and filenames without offering invalid options', { skip: process.platform === 'win32' }, (t) => {
  withFixture((dir) => {
    const probe = spawnSync('zsh', ['-fc', 'zmodload zsh/zpty'], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, ZDOTDIR: dir },
      stdio: 'ignore',
      timeout: 3000,
    });
    if (probe.error?.code === 'ENOENT' || (!probe.error && probe.status === 1)) {
      t.skip('Zsh with the zpty module is not installed');
      return;
    }
    assert.ifError(probe.error);
    assert.equal(probe.status, 0);
    const rendered = run(dir, 'completions', 'zsh');
    assert.equal(rendered.status, 0, rendered.stderr);
    writeFileSync(join(dir, 'completion.zsh'), rendered.stdout);
    const note = join(dir, 'Report draft.md');
    writeFileSync(note, '# Synthetic note\n');

    // Run an interactive native Zsh without user profiles; the shell functions
    // record the completed argv without executing a document operation.
    const bootstrap = [
      'PS1=',
      'RPS1=',
      'bindkey -e',
      'autoload -Uz compinit',
      'compinit -i -D',
      'source ./completion.zsh',
      'immune() { printf "\\n%s%s" __IMMUNE_ ARGS__; printf "\\037%s" "$@"; printf "\\n"; }',
      'functions[dsh-immune-system]=$functions[immune]',
      'printf "\\n%s%s\\n" __IMMUNE_ READY__',
    ].join('; ');
    const driver = [
      'zmodload zsh/zpty || exit 2',
      'export ZDOTDIR="$HOME" TERM=xterm',
      'zpty session zsh -f -i || exit 3',
      "trap 'zpty -d session' EXIT",
      'zpty -w session "$1"',
      'shift',
      "zpty -rm session line $'*\\n__IMMUNE_READY__\\r\\n' || exit 4",
      'for command in "$@"; do',
      "  zpty -w session \"$command\"$'\\t'",
      "  zpty -rm session line $'*\\n__IMMUNE_ARGS__\\037*\\r\\n' || exit 5",
      '  print -rn -- "$line"',
      'done',
    ].join('\n');
    const cases = [
      ['immune sync-doc --ou', ['sync-doc', '--out']],
      ['dsh-immune-system sync-doc --min', ['sync-doc', '--min-hits']],
      ['immune sync-doc --he', ['sync-doc', '--help']],
      ['dsh-immune-system sync-doc --out Rep', ['sync-doc', '--out', 'Report draft.md']],
      ['immune sync-doc --out=Rep', ['sync-doc', '--out=Report draft.md']],
      ['dsh-immune-system sync-doc --min-hits 0 --ou', ['sync-doc', '--min-hits', '0', '--out']],
      ['immune sync-doc --d', ['sync-doc', '--d']],
      ['dsh-immune-system sync-doc -- --he', ['sync-doc', '--', '--he']],
      ['immune sy', ['sync-doc']],
    ];
    const completion = launch(dir, 'zsh', ['-f', '-c', driver, '_', bootstrap, ...cases.map(([input]) => input)]);
    assert.equal(completion.status, 0, completion.stderr);
    const actual = Array.from(completion.stdout.matchAll(/(?:^|\n)__IMMUNE_ARGS__\x1f([^\r\n]+)/g), (m) => m[1].split('\x1f'));
    assert.deepEqual(actual, cases.map(([, expected]) => expected));
    assert.equal(readFileSync(note, 'utf8'), '# Synthetic note\n');
  });
});

test('sync-doc refuses non-UTF-8 notes without writing replacement characters', () => {
  const start = '<!-- immune:generated start -->';
  const end = '<!-- immune:generated end -->';
  const note = '# Synthetic notes — café 巡检\r\n';
  const utf16 = Buffer.from(note, 'utf16le');
  const legacy = Buffer.from('# Café déjà vu\n', 'latin1');
  const fixtures = [
    Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
    legacy,
    Buffer.concat([legacy, Buffer.from(`${start}\nold\n${end}\n`)]),
    Buffer.concat([Buffer.from('# Interrupted Unicode note \n'), Buffer.from('尾').subarray(0, 2)]),
  ];
  for (const original of fixtures) {
    for (const explicit of [false, true]) {
      withFixture((dir) => {
        const target = explicit ? '巡检 Handbook.md' : 'AGENTS.md';
        const file = join(dir, target);
        writeFileSync(file, original);
        const before = statSync(file, { bigint: true });
        const result = run(dir, 'sync-doc', ...(explicit ? ['--out', target] : []));
        assert.equal(result.status, 1, result.stdout);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /target is not valid UTF-8; file was not changed/);
        assert.deepEqual(readFileSync(file), original);
        const after = statSync(file, { bigint: true });
        assert.equal(after.mtimeNs, before.mtimeNs);
        assert.equal(after.ino, before.ino);
      });
    }
  }
});

test('sync-doc accepts UTF-8 BOM, supplementary text and a literal replacement character', () => {
  for (const eol of ['\n', '\r\n']) {
    withFixture((dir) => {
      const file = join(dir, 'AGENTS.md');
      const prefix = '\uFEFF# Handwritten notes Café 汉字 🛰 with literal �' + eol + eol;
      writeFileSync(file, prefix);
      const start = '<!-- immune:generated start -->';
      const result = run(dir, 'sync-doc');
      assert.equal(result.status, 0, result.stderr);
      const bytes = readFileSync(file);
      assert.deepEqual(bytes.subarray(0, Buffer.byteLength(prefix + start + eol)),
        Buffer.from(prefix + start + eol));
    });
  }
});

test('sync-doc replaces a CRLF section without changing handwritten bytes', () => {
  withFixture((dir) => {
    const target = '巡检 Handbook.md';
    const file = join(dir, target);
    const start = '<!-- immune:generated start -->';
    const end = '<!-- immune:generated end -->';
    const before = '\uFEFF# Notes\r\n\r\nHandwritten paragraph.  \r\n\r\n';
    const after = ' \t\r\n\r\n尾部内容\r\n';
    writeFileSync(file, before + start + '\r\nold rules\r\n' + end + after);
    let output;
    for (let i = 0; i < 2; i++) {
      const result = run(dir, 'sync-doc', '--out', target);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /section replaced/);
      const data = readFileSync(file, 'utf8');
      assert.ok(data.startsWith(before + start + '\r\n'));
      assert.ok(data.endsWith(end + after));
      assert.doesNotMatch(data.replace(/\r\n/g, ''), /[\r\n]/);
      assert.doesNotMatch(data, /old rules/);
      if (i) assert.equal(data, output);
      else output = data;
    }
  });
});

test('sync-doc appends with CRLF without trimming the note prefix', () => {
  withFixture((dir) => {
    const target = 'notes.md';
    const file = join(dir, target);
    const start = '<!-- immune:generated start -->';
    const original = '# CRLF\r\nFinal handwritten line with a hard break.  ';
    writeFileSync(file, original);
    const result = run(dir, 'sync-doc', '--out=' + target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /appended/);
    const data = readFileSync(file, 'utf8');
    assert.ok(data.startsWith(original + '\r\n\r\n' + start + '\r\n'));
    assert.doesNotMatch(data.replace(/\r\n/g, ''), /[\r\n]/);
    assert.ok(data.endsWith('<!-- immune:generated end -->\r\n'));
    const replay = run(dir, 'sync-doc', '--out=' + target);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(readFileSync(file, 'utf8'), data);
  });
});

test('syncDoc preserves custom heading line endings without touching handwritten CRLF', () => {
  const start = '<!-- immune:generated start -->';
  const end = '<!-- immune:generated end -->';
  const heading = '## Heading\r\nCustom line\n第四行';
  const headingCRLF = '## Heading\r\nCustom line\r\n第四行';
  const store = { exportable: () => [] };
  const prefix = '\uFEFF# Notes\r\nAuthored hard break.  \r\n\r\n';
  const suffix = ' \t\r\n\r\n手写尾注  \r\n';
  withFixture((dir) => {
    for (const [name, original, trailer, replaced] of [
      ['append', prefix, '\r\n', false],
      ['replace', prefix + start + '\r\nold\r\n' + end + suffix, suffix, true],
    ]) {
      const file = join(dir, name + '.md');
      writeFileSync(file, original);
      assert.equal(syncDoc(store, { file, heading }).replaced, replaced);
      const data = readFileSync(file, 'utf8');
      assert.ok(data.startsWith(prefix + start + '\r\n\r\n' + headingCRLF + '\r\n\r\n'));
      assert.ok(data.endsWith(end + trailer));
      assert.doesNotMatch(data.replace(/\r\n/g, ''), /[\r\n]/);
      assert.equal(syncDoc(store, { file, heading }).replaced, true);
      assert.equal(readFileSync(file, 'utf8'), data);
    }
    // Do not pick a new format for LF-only or mixed authored input.
    for (const [name, authored] of [['lf', '# LF note\n'], ['mixed', '# Mixed\r\nauthored\n']]) {
      const file = join(dir, name + '.md');
      writeFileSync(file, authored);
      syncDoc(store, { file, heading });
      const data = readFileSync(file, 'utf8');
      assert.ok(data.startsWith(authored + '\n' + start + '\n\n' + heading + '\n\n'));
      assert.ok(data.endsWith(end + '\n'));
    }
  });
});
