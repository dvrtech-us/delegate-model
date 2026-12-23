'use strict';

/** Command line behaviour: usage errors, --brief-file, --worktree, agents. */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const EXTERNAL = ['--sandbox', 'external'];

async function raw(w, args, env) {
  const r = await h.exec(w, h.DELEGATE, args, { env });
  return { code: r.code, stdout: r.stdout, e: h.checkEnvelope(r) };
}

describe('cli', { concurrency: 8, skip: h.posixSkip }, () => {
  test('usage errors are exit 2 envelopes', async () => {
    const w = h.world();
    const cwd = ['--cwd', w.repo];
    await Promise.all(
      [
        [],
        ['grok', ...cwd, '--', 'hi'],
        ['grok', '--mode', 'read', '--cwd', 'rel/path'],
        ['nope', '--mode', 'read', ...cwd],
        ['custom', '--mode', 'read', ...cwd],
        ['grok', '--mode', 'read', '--cwd', path.join(w.root, 'missing'), '--', 'x'],
        ['grok', '--mode', 'read', ...cwd, '--bogus'],
      ].map(async (args) => {
        const r = await raw(w, args);
        assert.deepStrictEqual([r.code, r.e.exitCode, r.e.error.class], [2, 2, 'usage'], args.join(' '));
      })
    );
    assert.deepStrictEqual(h.runDirs(w), []);
  });

  test('--max-turns is rejected and points at --timeout', async () => {
    const w = h.world();
    for (const flag of [['--max-turns', '5'], ['--max-turns=5']]) {
      const r = await raw(w, ['grok', '--mode', 'write', '--cwd', w.repo, ...flag, '--', 'x']);
      assert.deepStrictEqual([r.code, r.e.error.class], [2, 'usage']);
      assert.match(r.e.error.message, /no turn limit.*--timeout/);
    }
  });

  test('--brief-file: read alone, refused with another brief', async () => {
    const w = h.world();
    const file = path.join(w.root, 'brief.txt');
    fs.writeFileSync(file, 'the real plan\n');
    const base = ['grok', '--mode', 'read', '--cwd', w.repo, ...EXTERNAL, '--brief-file', file];
    for (const extra of [['--', 'trailing'], ['positional']]) {
      const r = await raw(w, base.concat(extra));
      assert.deepStrictEqual([r.code, r.e.error.class], [2, 'usage']);
    }
    const r = await raw(w, base);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(fs.readFileSync(path.join(path.dirname(r.e.rawLog), 'stdin.txt'), 'utf8'), 'the real plan\n');
  });

  test('--worktree creates, then reuses, a sibling on delegate/NAME', async () => {
    const w = h.world();
    const args = EXTERNAL.concat('--worktree', 'task');
    const mock = { steps: [{ write: ['in-wt.txt', 'x'] }, { say: 'OK' }] };
    const first = await h.delegate(w, 'grok', { mode: 'write', args, mock });
    const wt = `${w.repo}-wt-task`;
    assert.deepStrictEqual(first.e.worktree, { path: wt, branch: 'delegate/task', created: true });
    assert.deepStrictEqual([first.e.cwd, first.e.changes.files], [wt, [{ path: 'in-wt.txt', status: 'added' }]]);
    assert.ok(!fs.existsSync(path.join(w.repo, 'in-wt.txt')));
    const second = await h.delegate(w, 'grok', { args });
    assert.deepStrictEqual([second.e.ok, second.e.worktree.created], [true, false]);
  });

  test('--worktree under bwrap: the agent can commit', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const mock = { steps: [{ git: ['commit', '-q', '--allow-empty', '-m', 'in worktree'] }, { say: 'OK' }] };
    const { e } = await h.delegate(w, 'claude', { mode: 'write', args: ['--worktree', 'c'], mock });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error) + e.stderrTail);
    assert.match(e.text, /\[git commit:ok\]/);
    assert.deepStrictEqual(e.changes.commits.map((c) => c.subject), ['in worktree']);
  });

  test('--worktree: non-git folder, bad name, DELEGATE_NO_WORKTREE', async () => {
    const plain = h.world({ git: false });
    const w = h.world();
    const run = (world, extra, env) => raw(world, ['grok', '--mode', 'read', '--cwd', world.repo, ...EXTERNAL, ...extra, '--', 'x'], env);
    const results = await Promise.all([
      run(plain, ['--worktree', 'x']),
      run(w, ['--worktree=../up']),
      run(w, ['--worktree', 'x'], { DELEGATE_NO_WORKTREE: '1' }),
    ]);
    for (const r of results) assert.deepStrictEqual([r.code, r.e.error.class], [2, 'usage']);
    assert.match(results[2].e.error.message, /DELEGATE_NO_WORKTREE/);
    assert.ok(!fs.existsSync(`${w.repo}-wt-x`) && !fs.existsSync(`${plain.repo}-wt-x`));
  });

  test('agents --json and the table', async () => {
    const w = h.world();
    const r = await h.exec(w, h.DELEGATE, ['agents', '--json']);
    assert.strictEqual(r.code, 0);
    const rows = JSON.parse(r.stdout);
    const by = Object.fromEntries(rows.map((x) => [x.name, x]));
    const linux = process.platform === 'linux';
    for (const [name, tested] of [['grok', linux], ['codex', linux], ['opencode', linux], ['claude', linux]]) assert.deepStrictEqual([by[name].installed, by[name].tested], [true, tested], name);
    assert.strictEqual(by.claude.sandbox, 'bwrap');
    assert.strictEqual(by.codex.sandbox, 'native');
    assert.strictEqual(by.codex.program, 'codex-acp');
    for (const x of rows) assert.ok(x.title && x.program && x.install, x.name);
    const table = await h.exec(w, h.DELEGATE, ['agents']);
    assert.strictEqual(table.code, 0);
    assert.strictEqual(table.stdout.trim().split('\n').length, rows.length);
    assert.match(table.stdout, /^\w+\s+(not )?installed\s+untested\s+bwrap$/m);
  });
});
