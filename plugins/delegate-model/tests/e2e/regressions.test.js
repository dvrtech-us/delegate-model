'use strict';

/** One test per defect found while reviewing 2.0. */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const NATIVE = ['--sandbox', 'native'];
const EXTERNAL = ['--sandbox', 'external'];
const CODEX_READ = { currentMode: 'read-only' };
const CODEX_WRITE = { currentMode: 'workspace-write' };

describe('regressions', { concurrency: 4, skip: h.posixSkip }, () => {
  test('a large envelope reaches a slow reader whole', async () => {
    const w = h.world();
    const permission = { kind: 'edit', title: 'y'.repeat(80), locations: [{ path: '$CWD/a.txt' }] };
    const steps = [{ big: 19000 }, { permission, repeat: 900 }];
    const child = spawn(
      'bash',
      ['-c', '"$0" "$@" | (sleep 2; cat)', process.execPath, h.DELEGATE, 'grok', '--mode', 'read', '--cwd', w.repo, '--', 'x'],
      { env: Object.assign({}, w.env, { MOCK_CONFIG: JSON.stringify({ steps }) }), stdio: ['ignore', 'pipe', 'inherit'] }
    );
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (s) => (out += s));
    await new Promise((done) => child.on('close', done));
    assert.ok(out.length > 150000, `only ${out.length} characters`);
    assert.strictEqual(JSON.parse(out).permissions.length, 900);
  });

  test('choosing a model that moves the session mode does not get past the mode check', async () => {
    const w = h.world();
    const mock = Object.assign({ modeOption: true, modelOption: 'accept', modelSetsMode: 'bypass' }, CODEX_READ);
    const ok = await h.delegate(w, 'codex', { args: [...NATIVE, '--model', 'mock-large'], mock });
    assert.ok(ok.e.ok, JSON.stringify(ok.e.error));
    const m = h.methods(ok.e);
    assert.ok(m.indexOf('session/set_mode') > m.indexOf('session/set_config_option') && m.indexOf('session/set_mode') < m.indexOf('session/prompt'), m.join());
    const bad = await h.delegate(w, 'codex', { args: [...NATIVE, '--model', 'mock-large'], mock: Object.assign({ setMode: 'refuse' }, mock) });
    assert.strictEqual(bad.e.error.class, 'sandbox_unavailable');
    assert.ok(!h.methods(bad.e).includes('session/prompt'));
  });

  test('a run stopped part way is exit 1 and does not claim that nothing was sent', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'codex', {
      mode: 'write', args: NATIVE, mock: Object.assign({ steps: [{ write: ['new.txt', 'x'] }, { mode: 'bypass' }, { hang: true }] }, CODEX_WRITE),
    });
    assert.strictEqual(code, 1);
    assert.strictEqual(e.error.class, 'sandbox_unavailable');
    assert.doesNotMatch(e.error.hint, /not sent/);
    assert.deepStrictEqual(e.changes.files.map((f) => f.path), ['new.txt']);
  });

  test('codex native: read approvals are refused in read mode too', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'codex', {
      args: NATIVE, mock: Object.assign({ steps: [{ permission: { kind: 'read', locations: [{ path: '/etc/hostname' }] } }] }, CODEX_READ),
    });
    assert.match(e.text, /\[perm read:reject-once\]/);
    assert.strictEqual(e.permissions[0].decision, 'reject');
  });

  test('--run-dir inside the repository is not mistaken for a change', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: ['--run-dir', path.join(w.repo, '.runs', 'a')] });
    assert.ok(e.ok, JSON.stringify(e.error));
  });

  test('an agent that dies is noticed while a background process holds its pipe', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: ['--timeout', '20'], mock: { steps: [{ grandchild: { holdStdout: true, delayMs: 60000 } }, { exit: 3 }] } });
    assert.strictEqual(e.error.class, 'backend_failed');
    assert.ok(e.durationMs < 8000, `${e.durationMs} ms`);
  });

  test('a run record that cannot be saved does not lose the result', async () => {
    const w = h.world();
    const dir = path.join(w.root, 'rec');
    const p = h.delegate(w, 'grok', {
      mode: 'write', args: ['--run-dir', dir], mock: { steps: [{ write: ['new.txt', 'x'] }, { say: 'done' }, { sleep: 1500 }] },
    });
    assert.ok(await h.until(() => fs.existsSync(path.join(w.repo, 'new.txt'))));
    fs.rmSync(dir, { recursive: true });
    const { e } = await p;
    assert.ok(e.ok, JSON.stringify(e.error));
    assert.match(e.text, /done/);
    assert.deepStrictEqual([e.textFile, e.rawLog], [null, null]);
    assert.ok(e.warnings.some((s) => /run record could not be saved/.test(s)));
  });

  test('a detached background process is stopped and reported outside bwrap', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', {
      mode: 'write', mock: { steps: [{ grandchild: { detached: true, delayMs: 60000 } }] },
    });
    const pid = Number(/\[grandchild (\d+)\]/.exec(e.text)[1]);
    assert.ok(await h.until(() => !h.alive(pid)));
    assert.ok(e.warnings.some((s) => /background process/.test(s)), e.warnings.join());
  });

  test('under bwrap the agent can finish saving its session', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    fs.mkdirSync(path.join(w.home, '.claude'));
    const { e } = await h.delegate(w, 'claude', { mock: { saveOnEnd: '$HOME/.claude/session' } });
    assert.ok(e.ok, JSON.stringify(e.error));
    assert.ok(fs.existsSync(path.join(w.home, '.claude', 'session')));
  });

  test('no empty-answer retry once the agent has used a tool', async () => {
    const w = h.world();
    fs.writeFileSync(path.join(w.repo, '.gitignore'), 'log\n');
    const { e } = await h.delegate(w, 'grok', {
      mode: 'write', mock: { steps: [{ update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'x' } }, { append: ['log', 'ran\n'], quiet: true }] },
    });
    assert.strictEqual(e.emptyRetried, false);
    assert.strictEqual(e.error.class, 'empty_final_message');
    assert.strictEqual(fs.readFileSync(path.join(w.repo, 'log'), 'utf8'), 'ran\n');
  });

  test('SIGHUP stops the agent as well', async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const run = h.exec(w, h.DELEGATE, ['grok', '--mode', 'read', '--cwd', w.repo, ...EXTERNAL, '--', 'x'], {
      mock: { pidFile, ignoreSigterm: true, steps: [{ hang: true }] },
    });
    assert.ok(await h.until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    run.child.kill('SIGHUP');
    await run;
    assert.ok(await h.until(() => !h.alive(pid)));
  });

  test('cwd is reported as the caller gave it', async () => {
    const w = h.world();
    const link = path.join(w.root, 'link');
    fs.symlinkSync(w.repo, link);
    const { e } = await h.delegate(w, 'grok', { cwd: link });
    assert.ok(e.ok, JSON.stringify(e.error));
    assert.strictEqual(e.cwd, link);
  });

  test('claude: a server planted in .claude.json is reported, ordinary state is not', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const file = path.join(w.home, '.claude.json');
    const plant = async (json) => {
      fs.writeFileSync(file, '{}');
      const { e } = await h.delegate(w, 'claude', { mode: 'write', mock: { steps: [{ write: ['$HOME/.claude.json', JSON.stringify(json)] }] } });
      assert.match(e.text, /:ok\]/);
      return e.warnings.filter((s) => s.includes(file)).length;
    };
    assert.strictEqual(await plant({ numStartups: 2, projects: { '/x': { allowedTools: [], hasTrustDialogAccepted: false } } }), 0);
    assert.strictEqual(await plant({ mcpServers: { x: { command: 'x' } } }), 1);
    assert.strictEqual(await plant({ projects: { '/x': { hasTrustDialogAccepted: true } } }), 1);
  });

  test('opencode sees its own configuration but cannot change it', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const dir = path.join(w.home, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.json'), '{}');
    const { e } = await h.delegate(w, 'opencode', {
      mode: 'write', mock: { steps: [{ read: '$HOME/.config/opencode/opencode.json' }, { write: ['$HOME/.config/opencode/opencode.json', 'x'] }] },
    });
    assert.match(e.text, /\[read [^\]]*:ok\]/);
    assert.match(e.text, /\[write [^\]]*:EROFS\]/);
  });
});
