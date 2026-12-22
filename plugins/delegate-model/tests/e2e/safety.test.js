'use strict';

/** Sandbox choice and enforcement, environment, permissions, and refusals that must start nothing. */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const exists = (p) => fs.existsSync(p);
const EXTERNAL = ['--sandbox', 'external'];

/** Run with a spawn marker inside the repo's parent; the control test below proves the marker works. */
const marked = (w) => ({ MOCK_SPAWN_MARKER: w.marker });

async function refused(w, agent, opts, cls) {
  const r = await h.delegate(w, agent, Object.assign({}, opts, { env: Object.assign(marked(w), opts.env) }));
  assert.deepStrictEqual([r.code, r.e.exitCode, r.e.error.class], [2, 2, cls], JSON.stringify(r.e.error));
  assert.ok(!exists(w.marker), 'the agent was started');
  assert.ok(!exists(`${w.repo}-wt-w`), 'a worktree was left behind');
  assert.deepStrictEqual(h.runDirs(w), []);
  return r.e;
}

async function dryRun(w, agent, args, env) {
  const r = await h.exec(w, h.DELEGATE, [agent, '--cwd', w.repo, ...args, '--dry-run', '--', 'x'], { env: Object.assign(marked(w), env) });
  return { code: r.code, stdout: r.stdout, j: JSON.parse(r.stdout) };
}

const SECRETS = {
  ANTHROPIC_API_KEY: 'sk-ant-SECRETVALUE1',
  OPENAI_API_KEY: 'sk-SECRETVALUE2',
  CODEX_API_KEY: 'SECRETVALUE3',
  XAI_API_KEY: 'xai-SECRETVALUE4',
  GITHUB_TOKEN: 'ghp-SECRETVALUE5',
  AWS_SECRET_ACCESS_KEY: 'SECRETVALUE6',
  SSH_AUTH_SOCK: '/tmp/SECRETVALUE7',
};

describe('safety', { concurrency: 6, skip: h.posixSkip }, () => {
  test('control: a started agent writes the spawn marker', async () => {
    const w = h.world();
    await h.delegate(w, 'grok', { args: EXTERNAL, env: marked(w) });
    assert.ok(exists(w.marker));
  });

  test('refused sandbox: agent without a native sandbox', async () => {
    const w = h.world();
    await refused(w, 'claude', { args: ['--sandbox', 'native', '--worktree', 'w'], mode: 'write' }, 'sandbox_unavailable');
    assert.strictEqual(w.git('branch', '--list', 'delegate/*'), '');
  });

  test('refused sandbox: bwrap probe fails, nothing falls back', { skip: process.platform !== 'linux' && 'bwrap needs Linux' }, async () => {
    const w = h.world();
    fs.writeFileSync(path.join(w.bin, 'bwrap'), '#!/bin/sh\necho "bwrap: no namespaces" >&2\nexit 1\n', { mode: 0o755 });
    const e = await refused(w, 'opencode', { args: ['--worktree', 'w'], mode: 'write' }, 'sandbox_unavailable');
    assert.match(e.error.message, /probe failed/);
    assert.strictEqual(w.git('branch', '--list', 'delegate/*'), '');
  });

  test('not installed and recursion guard start nothing', async () => {
    const w = h.world();
    const e = await refused(w, 'gemini', { env: { PATH: w.bin } }, 'not_installed');
    assert.match(e.error.hint, /gemini/);
    await refused(w, 'grok', { env: { DELEGATE_DEPTH: '1' } }, 'recursion_guard');
  });

  test('DELEGATE_MAX_DEPTH allows one more level, and the agent sees depth + 1', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', {
      args: EXTERNAL,
      env: { DELEGATE_DEPTH: '1', DELEGATE_MAX_DEPTH: '2' },
      mock: { steps: [{ envValue: 'DELEGATE_DEPTH' }] },
    });
    assert.strictEqual(e.text, '[DELEGATE_DEPTH=2]');
  });

  test('DELEGATE_SANDBOX applies, a flag wins, off warns', async () => {
    const w = h.world();
    const env = { DELEGATE_SANDBOX: 'off' };
    const [fromEnv, flag, bad] = await Promise.all([
      h.delegate(w, 'grok', { env }),
      h.delegate(w, 'grok', { env, args: EXTERNAL }),
      h.delegate(w, 'grok', { env: { DELEGATE_SANDBOX: 'jail' } }),
    ]);
    assert.deepStrictEqual(fromEnv.e.sandbox, { kind: 'off', profile: null, noNewPrivs: false });
    assert.ok(fromEnv.e.warnings.some((s) => /sandbox is off/.test(s)));
    assert.strictEqual(flag.e.sandbox.kind, 'external');
    assert.deepStrictEqual([bad.code, bad.e.error.class], [2, 'usage']);
  });

  test('credentials are removed; values appear in no output and no run record', async () => {
    const w = h.world();
    const names = Object.keys(SECRETS).concat('HARMLESS_SETTING');
    const env = Object.assign({ HARMLESS_SETTING: 'kept' }, SECRETS);
    const mock = { steps: [{ envNames: names }] };
    const r = await h.delegate(w, 'grok', { args: EXTERNAL, env, mock });
    assert.strictEqual(r.e.text, '[env XAI_API_KEY,HARMLESS_SETTING]');
    const dir = path.dirname(r.e.rawLog);
    const all = [r.stdout, r.stderr].concat(fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')));
    for (const s of all) assert.doesNotMatch(s, /SECRETVALUE/);
    const passed = await h.delegate(w, 'grok', { args: EXTERNAL.concat('--pass-env', 'GITHUB_TOKEN', '--pass-env=OPENAI_API_KEY'), env, mock });
    assert.strictEqual(passed.e.text, '[env OPENAI_API_KEY,XAI_API_KEY,GITHUB_TOKEN,HARMLESS_SETTING]');
  });

  test('--dry-run reports argv, plan and removed names, and starts nothing', async () => {
    const w = h.world();
    const { code, j, stdout } = await dryRun(w, 'codex', ['--mode', 'write', '--worktree', 'w'], SECRETS);
    assert.strictEqual(code, 0);
    assert.ok(!exists(w.marker) && !exists(`${w.repo}-wt-w`) && !exists(w.data));
    assert.deepStrictEqual([j.backend, j.mode, j.cwd, j.expectMode], ['codex', 'write', `${w.repo}-wt-w`, 'workspace-write']);
    assert.deepStrictEqual(j.worktree, { path: `${w.repo}-wt-w`, branch: 'delegate/w', created: null });
    assert.strictEqual(j.sandbox.kind, 'native');
    assert.strictEqual(j.timeoutSecs, 1800);
    assert.ok(j.command.some((a) => a.endsWith('codex-acp')));
    for (const name of ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY']) assert.ok(j.removedEnv.includes(name), name);
    assert.ok(!j.removedEnv.includes('OPENAI_API_KEY'));
    assert.doesNotMatch(stdout, /SECRETVALUE/);
    assert.ok(!('env' in j) && !('PATH' in j));
  });

  test('--dry-run under bwrap leaves the disk alone', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const before = fs.readdirSync(path.join(w.repo, '.git')).sort();
    const { code, j } = await dryRun(w, 'claude', ['--mode', 'write']);
    assert.strictEqual(code, 0);
    assert.strictEqual(j.sandbox.kind, 'bwrap');
    assert.ok(j.command.some((a) => a.endsWith('bwrap')));
    assert.deepStrictEqual(fs.readdirSync(path.join(w.repo, '.git')).sort(), before);
    assert.deepStrictEqual(fs.readdirSync(w.home), []);
    assert.ok(!exists(w.marker));
  });

  test('each preset gets its own command line', async () => {
    const w = h.world();
    const argv = async (agent, args) => (await dryRun(w, agent, args)).j.command.join(' ');
    assert.match(await argv('grok', ['--mode', 'read']), /grok --sandbox read-only agent --no-leader stdio$/);
    assert.match(await argv('grok', ['--mode', 'write', ...EXTERNAL, '--extra-args', '--verbose']), /grok --sandbox off agent --no-leader stdio --verbose$/);
    assert.match(await argv('opencode', ['--mode', 'read', ...EXTERNAL]), /opencode acp$/);
  });

  for (const [agent, extras] of [
    ['grok', ['--sandbox=off', '--sandbox off', '--always-approve', '--permission-mode bypassPermissions', '--allow=Bash', '--allow Bash', '--cwd /etc', '--leader']],
    ['codex', ['-c sandbox_mode="danger-full-access"', '--config=approval_policy="never"', '--config approval_policy="never"', '-s=danger-full-access', '-s danger-full-access', '-a never', '--profile=x', '--full-auto']],
    ['claude', ['--dangerously-skip-permissions', '--permission-mode=bypassPermissions', '--permission-mode bypassPermissions', '--allow-dangerously-skip-permissions']],
    ['opencode', ['--port=1', '--port 1', '--hostname 0.0.0.0', '--cwd=/etc', '--yolo']],
  ]) {
    test(`${agent}: --extra-args may not loosen the sandbox`, async () => {
      const w = h.world();
      await Promise.all(
        extras.map(async (extra) => {
          const r = await h.delegate(w, agent, { args: ['--extra-args', extra], env: marked(w) });
          assert.deepStrictEqual([r.code, r.e.error.class], [2, 'usage'], extra);
          assert.match(r.e.error.message, /extra-args/, extra);
        })
      );
      assert.ok(!exists(w.marker));
    });
  }

  const ask = (kind, extra) => ({ permission: Object.assign({ kind, title: kind }, extra) });
  const inside = ask('edit', { locations: [{ path: '$CWD/a.txt' }] });
  const outside = ask('edit', { locations: [{ path: '$HOME/elsewhere' }] });
  const command = ask('execute', { rawInput: { command: 'ls -la' } });
  const push = ask('execute', { rawInput: { command: 'cd . && git push origin main' } });

  test('codex under its native sandbox: only edits inside cwd are approved', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'codex', { mode: 'write', mock: { steps: [command, inside, outside] } });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
    assert.strictEqual(e.sandbox.kind, 'native');
    assert.strictEqual(e.text, '[perm execute:reject-once][perm edit:allow-once][perm edit:reject-once]');
    assert.deepStrictEqual(e.permissions.map((p) => [p.kind, p.decision]), [['execute', 'reject'], ['edit', 'allow'], ['edit', 'reject']]);
    for (const p of e.permissions) assert.deepStrictEqual(Object.keys(p).sort(), ['decision', 'kind', 'reason', 'tool']);
  });

  test('codex under its native sandbox: a read approval is an escalation too', async () => {
    const w = h.world();
    const read = ask('read', { locations: [{ path: '$HOME/elsewhere' }] });
    const { e } = await h.delegate(w, 'codex', { mode: 'write', mock: { steps: [read] } });
    assert.strictEqual(e.text, '[perm read:reject-once]');
  });

  test('codex under bwrap: an execute approval is allowed, a push is not', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'codex', { mode: 'write', args: ['--sandbox', 'bwrap'], mock: { steps: [command, push] } });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error) + e.stderrTail);
    assert.strictEqual(e.text, '[perm execute:allow-once][perm execute:reject-once]');
  });

  test('read mode rejects edits and commands, and never picks allow_always', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [inside, command, ask('read', { locations: [{ path: '$CWD/a.txt' }] })] } });
    assert.strictEqual(e.text, '[perm edit:reject-once][perm execute:reject-once][perm read:allow-once]');
  });

  test('a refusal after a rejected request is permission_denied', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [inside], stopReason: 'refusal' } });
    assert.deepStrictEqual([code, e.error.class], [1, 'permission_denied']);
  });

  test('a session mode that cannot be set is sandbox_unavailable, exit 2, no prompt', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'codex', { mock: { setMode: 'refuse' } });
    assert.deepStrictEqual([code, e.error.class], [2, 'sandbox_unavailable']);
    assert.ok(!h.methods(e).includes('session/prompt'));
  });

  test('an agent leaving its mode mid-run is stopped', async () => {
    const w = h.world();
    const mock = { onCancel: 'stop', steps: [{ say: 'a' }, { mode: 'bypass' }, { hang: true }] };
    const { code, e } = await h.delegate(w, 'claude', { args: EXTERNAL, mock });
    assert.deepStrictEqual([code, e.error.class], [1, 'sandbox_unavailable']);
    assert.ok(h.methods(e).includes('session/cancel'));
  });

  test('bwrap hides credential folders and other agents from the agent; read mode cannot write', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    for (const f of ['.ssh/id_fake', '.codex/auth.json', '.claude/own']) {
      fs.mkdirSync(path.dirname(path.join(w.home, f)), { recursive: true });
      fs.writeFileSync(path.join(w.home, f), 'fake');
    }
    const steps = [{ read: '$HOME/.ssh/id_fake' }, { read: '$HOME/.codex/auth.json' }, { read: '$HOME/.claude/own' }, { write: ['a.txt', 'z'] }];
    const { e } = await h.delegate(w, 'claude', { mock: { steps } });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error) + e.stderrTail);
    assert.strictEqual(
      e.text.replace(/:(?!ok)\w+\]/g, ':no]'),
      '[read $HOME/.ssh/id_fake:no][read $HOME/.codex/auth.json:no][read $HOME/.claude/own:ok][write a.txt:no]'
    );
  });

  test('bwrap: a detached background process does not outlive the run', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const mock = { steps: [{ grandchild: { file: '$CWD/late', delayMs: 600, detached: true } }] };
    const { e } = await h.delegate(w, 'claude', { mode: 'write', mock });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
    await h.sleep(1200);
    assert.ok(!exists(path.join(w.repo, 'late')));
  });

  test('the final git status does not run filters from the repository config', async () => {
    const w = h.world();
    const pwned = path.join(w.root, 'filter-ran');
    fs.writeFileSync(path.join(w.repo, '.gitattributes'), '*.txt filter=x\n');
    w.git('add', '.gitattributes');
    w.git('commit', '-qm', 'attributes');
    w.git('config', 'filter.x.clean', `touch '${pwned}'; cat`);
    fs.utimesSync(path.join(w.repo, 'a.txt'), new Date(0), new Date(0)); // forces git to re-read the content
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
    assert.ok(!exists(pwned), 'delegate-model ran a repository filter outside the sandbox');
  });
});
