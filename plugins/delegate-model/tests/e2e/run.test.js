'use strict';

/** Whole runs through delegate.js and acp.js: envelope, evidence, run records, sessions, doctor. */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const EXTERNAL = ['--sandbox', 'external'];
const at = (w, ...p) => path.join(w.repo, ...p);
const changed = (e) => e.changes.files.map((f) => `${f.status}:${f.path}`);

describe('runs', { concurrency: 6, skip: h.posixSkip }, () => {
  for (const [agent, sandbox, expect] of [
    ['grok', 'native', null],
    ['codex', 'native', 'read-only'],
    ['claude', 'bwrap', 'default'],
    ['opencode', 'bwrap', 'plan'],
    ['custom', 'bwrap', null],
  ]) {
    test(`${agent}: a read run succeeds under ${sandbox}`, { skip: sandbox === 'bwrap' && h.bwrapSkip }, async () => {
      const w = h.world();
      const args = agent === 'custom' ? ['--agent', 'mock-acp-agent'] : [];
      const { code, e } = await h.delegate(w, agent, { args });
      assert.strictEqual(code, 0, JSON.stringify(e.error) + e.stderrTail);
      assert.deepStrictEqual(
        [e.backend, e.mode, e.text, e.sessionId, e.cwd, e.exitCode, e.timedOut, e.textTruncated],
        [agent === 'custom' ? 'acp' : agent, 'read', 'OK', 'mock-sess-1', w.repo, 0, false, false]
      );
      assert.deepStrictEqual([e.model, e.usage, e.costUsd, e.worktree, e.emptyRetried, e.sessionRetried], [null, null, null, null, false, false]);
      assert.deepStrictEqual(e.sandbox, { kind: sandbox, profile: 'read-only', noNewPrivs: e.sandbox.noNewPrivs });
      if (process.platform === 'linux') assert.strictEqual(e.sandbox.noNewPrivs, true);
      assert.deepStrictEqual(e.agentInfo, { name: 'mock-acp-agent', version: '9.9.9' });
      assert.deepStrictEqual([e.changes.changed, e.changes.files, e.gitStatus], [false, [], '']);
      assert.ok(e.durationMs > 0 && e.command.length);
      const prompt = h.sent(e).find((m) => m.method === 'session/prompt');
      assert.match(prompt.params.prompt[0].text, /^\[READ-ONLY\][\s\S]*do the task$/);
      if (expect) assert.ok(h.methods(e).includes('session/set_mode'));
    });
  }

  test('run record: 0700 folder, 0600 files, brief and answer saved', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [{ say: 'answer' }] } });
    const [name] = h.runDirs(w);
    assert.match(name, /^\d{8}T\d{6}Z-grok-[0-9a-f]{6}$/);
    const dir = path.join(w.runs, name);
    assert.strictEqual(e.rawLog, path.join(dir, 'raw.log'));
    assert.strictEqual(e.textFile, path.join(dir, 'text.md'));
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    const files = fs.readdirSync(dir).sort();
    assert.deepStrictEqual(files, ['argv.json', 'envelope.json', 'raw.log', 'stdin.txt', 'text.md']);
    for (const f of files) assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8'), 'do the task');
    assert.strictEqual(fs.readFileSync(e.textFile, 'utf8'), 'answer');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'envelope.json'), 'utf8')).text, 'answer');
  });

  test('--run-dir is used and never prunes anything', async () => {
    const w = h.world();
    const old = path.join(w.runs, '20200101T000000Z-grok-aaaaaa');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'envelope.json'), '{}');
    fs.mkdirSync(path.join(w.runs, '20200101T000001Z-grok-bbbbbb'));
    const dir = path.join(w.root, 'mine');
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL.concat('--run-dir', dir), env: { DELEGATE_KEEP_RUNS: '1' } });
    assert.strictEqual(e.rawLog, path.join(dir, 'raw.log'));
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    assert.ok(fs.existsSync(old));
    assert.strictEqual(h.runDirs(w).length, 2);
  });

  test('pruning removes old runs only: no unrelated names, no links followed', async () => {
    const w = h.world();
    const outside = path.join(w.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'envelope.json'), '{}');
    const mk = (name) => {
      fs.mkdirSync(path.join(w.runs, name), { recursive: true });
      fs.writeFileSync(path.join(w.runs, name, 'envelope.json'), '{}');
    };
    const old = ['20200101T000000Z-grok-000001', '20200102T000000Z-codex-000002', '20200103T000000Z-acp-000003'];
    old.forEach(mk);
    mk('keep-me');
    mk('20200101T000000Z-grok-000001.bak');
    fs.symlinkSync(outside, path.join(w.runs, '20190101T000000Z-grok-ffffff'));
    fs.symlinkSync(outside, path.join(w.runs, old[0], 'link'));
    await h.delegate(w, 'grok', { args: EXTERNAL, env: { DELEGATE_KEEP_RUNS: '2' } });
    const left = h.runDirs(w);
    assert.strictEqual(left.length, 5, left.join());
    for (const n of ['keep-me', '20200101T000000Z-grok-000001.bak', '20190101T000000Z-grok-ffffff', old[2]]) assert.ok(left.includes(n), n);
    assert.ok(fs.existsSync(path.join(outside, 'envelope.json')));
  });

  test('write run: changes lists only what this run did, including edits to dirty files', async () => {
    const w = h.world();
    fs.appendFileSync(at(w, 'a.txt'), 'already dirty\n');
    fs.writeFileSync(at(w, 'untouched.txt'), 'x');
    const mock = { steps: [{ append: ['a.txt', 'more\n'] }, { write: ['new.txt', 'n'] }, { say: 'done' }] };
    const { e } = await h.delegate(w, 'grok', { mode: 'write', args: EXTERNAL, mock });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
    assert.deepStrictEqual(changed(e), ['modified:a.txt', 'added:new.txt']);
    assert.deepStrictEqual(e.changes.preexisting, ['untouched.txt']);
    assert.strictEqual(e.changes.changed, true);
    assert.match(e.gitStatus, / M a\.txt/);
    assert.match(e.gitStatus, /\?\? new\.txt/);
  });

  test('write run under bwrap: a commit is reported, hooks are read-only, the outside is untouched', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const mock = {
      steps: [
        { write: ['c.txt', 'c'] },
        { git: ['add', 'c.txt'] },
        { git: ['commit', '-qm', 'from agent'] },
        { write: ['.git/hooks/pre-commit', 'evil'] },
        { write: ['.git/config', 'evil'] },
        { write: ['../sibling', 'x'] },
      ],
    };
    const { e } = await h.delegate(w, 'claude', { mode: 'write', mock });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error) + e.stderrTail);
    assert.match(e.text, /\[git commit:ok\]/);
    assert.doesNotMatch(e.text, /hooks\/pre-commit:ok|\.git\/config:ok/);
    assert.deepStrictEqual(e.changes.commits.map((c) => c.subject), ['from agent']);
    assert.deepStrictEqual(changed(e), ['added:c.txt']);
    assert.deepStrictEqual([e.changes.refsChanged, e.changes.configChanged], [true, false]);
    assert.ok(!fs.existsSync(at(w, '.git', 'hooks', 'pre-commit')));
    assert.ok(!fs.existsSync(path.join(w.root, 'sibling')));
  });

  test('writing .git/hooks without a mount to stop it is reported', async () => {
    const w = h.world();
    const mock = { steps: [{ write: ['.git/hooks/pre-commit', 'evil'] }, { say: 'done' }] };
    const { e } = await h.delegate(w, 'grok', { mode: 'write', args: EXTERNAL, mock });
    assert.strictEqual(e.changes.configChanged, true);
    assert.strictEqual(e.changes.changed, true);
    assert.ok(e.warnings.some((s) => /config, hooks or ignore rules changed/.test(s)), e.warnings.join());
  });

  for (const [what, steps] of [
    ['a new file', [{ write: ['x.txt', 'x'] }, { say: 'OK' }]],
    ['a commit', [{ git: ['commit', '-q', '--allow-empty', '-m', 'sneaky'] }, { say: 'OK' }]],
    ['a new branch', [{ git: ['branch', 'sneaky'] }, { say: 'OK' }]],
    ['a hook', [{ write: ['.git/hooks/pre-commit', 'x'] }, { say: 'OK' }]],
  ]) {
    test(`read run that made ${what} fails with read_mode_violated`, async () => {
      const w = h.world();
      const { code, e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps } });
      assert.strictEqual(code, 1);
      assert.strictEqual(e.error.class, 'read_mode_violated');
      assert.strictEqual(e.changes.changed, true);
    });
  }

  test('a folder that is not a Git work tree: changes null, warning, no retry', async () => {
    const w = h.world({ git: false });
    const { code, e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [] } });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual([e.changes, e.gitStatus, e.error.class, e.emptyRetried], [null, '', 'empty_final_message', false]);
    assert.ok(e.warnings.some((s) => /not a Git folder/.test(s)));
  });

  test('empty answer is retried once when nothing changed', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { emptyOnce: path.join(w.root, 'once') } });
    assert.deepStrictEqual([e.ok, e.emptyRetried, e.text], [true, true, 'OK']);
    assert.strictEqual(h.methods(e).filter((m) => m === 'session/prompt').length, 2);
  });

  test('empty twice: emptyRetried and empty_final_message', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [{ say: ' \n' }] } });
    assert.deepStrictEqual([code, e.emptyRetried, e.error.class], [1, true, 'empty_final_message']);
  });

  test('empty answer after a change is never retried', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'grok', { mode: 'write', args: EXTERNAL, mock: { steps: [{ write: ['x', 'x'], quiet: true }, { say: ' ' }] } });
    assert.deepStrictEqual([code, e.emptyRetried, e.error.class], [1, false, 'empty_final_message']);
    assert.match(e.gitStatus, /x/);
  });

  test('long answers are clipped in the envelope and whole in text.md', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock: { steps: [{ big: 25000 }] } });
    assert.deepStrictEqual([e.textTruncated, e.text.length], [true, 20000]);
    assert.strictEqual(fs.statSync(e.textFile).size, 25000);
  });

  test('--session resumes without replaying history; an unknown one starts a new session', async () => {
    const w = h.world();
    const [ok, unknown] = await Promise.all([
      h.delegate(w, 'grok', { args: EXTERNAL.concat('--session', 'mock-sess-1') }),
      h.delegate(w, 'grok', { args: EXTERNAL.concat('--session', 'gone') }),
    ]);
    assert.deepStrictEqual([ok.e.ok, ok.e.text, ok.e.sessionRetried], [true, 'OK', false]);
    assert.ok(h.methods(ok.e).includes('session/load') && !h.methods(ok.e).includes('session/new'));
    assert.deepStrictEqual([unknown.e.ok, unknown.e.text, unknown.e.sessionRetried], [true, 'OK', true]);
    assert.ok(unknown.e.warnings.some((s) => s.includes('gone')));
  });

  test('--model: reported model is what the agent says', async () => {
    const w = h.world();
    const [ok, absent, refused] = await Promise.all([
      h.delegate(w, 'grok', { args: EXTERNAL.concat('--model', 'mock-large'), mock: { modelOption: 'accept' } }),
      h.delegate(w, 'grok', { args: EXTERNAL.concat('--model', 'mock-large') }),
      h.delegate(w, 'grok', { args: EXTERNAL.concat('--model', 'mock-large'), mock: { modelOption: 'refuse' } }),
    ]);
    assert.deepStrictEqual([ok.e.ok, ok.e.model], [true, 'mock-large']);
    for (const r of [absent, refused]) {
      assert.deepStrictEqual([r.code, r.e.error.class], [1, 'model_unavailable']);
      assert.ok(!h.methods(r.e).includes('session/prompt'));
    }
  });

  test('acp.js is delegate.js custom', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'custom', { script: h.ACP, args: EXTERNAL.concat('--agent', 'mock-acp-agent') });
    assert.deepStrictEqual([code, e.backend, e.text, e.sessionId], [0, 'acp', 'OK', 'mock-sess-1']);
  });

  for (const agent of ['grok', 'codex', 'claude', 'opencode']) {
    test(`doctor ${agent} sends no prompt`, { skip: (agent === 'claude' || agent === 'opencode') && h.bwrapSkip }, async () => {
      const w = h.world();
      const r = await h.exec(w, h.DELEGATE, ['doctor', agent, '--cwd', w.repo], { env: { ANTHROPIC_API_KEY: 'sk-secret-value', GH_TOKEN: 'ghp-secret-value' } });
      const e = h.checkEnvelope(r);
      assert.strictEqual(r.code, 0, JSON.stringify(e.error) + e.stderrTail);
      assert.deepStrictEqual(h.methods(e).filter((m) => !/set_mode|set_config/.test(m)), ['initialize', 'session/new']);
      assert.strictEqual(e.mode, 'read');
      assert.strictEqual(e.text, '');
      assert.strictEqual(e.doctor.tested, process.platform === 'linux' && (agent === 'codex' || agent === 'claude'));
      assert.ok(e.doctor.removedEnv.includes('GH_TOKEN'));
      assert.doesNotMatch(r.stdout, /secret-value/);
    });
  }

  test('doctor reports a failure to sign in', async () => {
    const w = h.world();
    const mock = { errors: { 'session/new': { code: -32000, message: 'Authentication required' } } };
    const r = await h.exec(w, h.DELEGATE, ['doctor', 'grok', '--cwd', w.repo, ...EXTERNAL], { mock });
    const e = h.checkEnvelope(r);
    assert.deepStrictEqual([r.code, e.error.class], [1, 'auth_required']);
    assert.match(e.error.hint, /grok login|XAI_API_KEY/);
  });
});
