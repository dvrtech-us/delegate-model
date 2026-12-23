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

  test('links planted in a run folder inside cwd are not written through', { skip: h.bwrapSkip }, async () => {
    const plant = async (sh) => {
      const w = h.world();
      const mine = path.join(w.home, 'mine');
      fs.mkdirSync(mine);
      for (const f of ['rc', 'text.md']) fs.writeFileSync(path.join(mine, f), 'mine\n');
      const { e } = await h.delegate(w, 'claude', {
        mode: 'write', args: ['--run-dir', path.join(w.repo, '.runs')], mock: { steps: [{ sh }, { sleep: 200 }, { say: 'PLANTED' }] },
      });
      assert.match(e.text, /\[sh:ok\]/);
      assert.deepStrictEqual(fs.readdirSync(mine).sort(), ['rc', 'text.md']);
      for (const f of ['rc', 'text.md']) assert.strictEqual(fs.readFileSync(path.join(mine, f), 'utf8'), 'mine\n');
      return e;
    };
    await plant('rm .runs/raw.log && ln -s $HOME/mine/rc .runs/raw.log && echo PLANTED >&2');
    await plant('ln -sf $HOME/mine/text.md .runs/text.md');
    const e = await plant('mv .runs old && ln -s $HOME/mine .runs');
    assert.ok(e.warnings.some((s) => /removed or replaced/.test(s)), e.warnings.join());
    assert.deepStrictEqual([e.textFile, e.rawLog], [null, null]);
  });

  test('a signal also stops processes that left the agent group', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const run = h.exec(w, h.DELEGATE, ['grok', '--mode', 'write', '--cwd', w.repo, ...EXTERNAL, '--', 'x'], {
      mock: { steps: [{ sh: `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 60' &` }, { hang: true }] },
    });
    assert.ok(await h.until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(h.alive(pid));
    run.child.kill('SIGTERM');
    assert.strictEqual((await run).code, 143);
    assert.ok(await h.until(() => !h.alive(pid)));
  });

  test('the agent of a nested run is stopped with the outer run', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const inner = JSON.stringify({ pidFile, ignoreSigterm: true, steps: [{ hang: true }] });
    const sh = `MOCK_CONFIG='${inner}' '${process.execPath}' '${h.DELEGATE}' grok --mode read --sandbox external --cwd '${w.repo}' -- x >/dev/null 2>&1 &
      i=0; while [ ! -s '${pidFile}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done`;
    const { e } = await h.delegate(w, 'grok', { mode: 'write', args: EXTERNAL, env: { DELEGATE_MAX_DEPTH: '2' }, mock: { steps: [{ sh }] } });
    assert.ok(e.ok, JSON.stringify(e.error));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(await h.until(() => !h.alive(pid)));
  });

  test('a retry that fails before its prompt does not claim that nothing was sent', async () => {
    const w = h.world();
    const { code, e } = await h.delegate(w, 'codex', {
      args: NATIVE, mock: Object.assign({ emptyOnce: path.join(w.root, 'once'), onRetry: { currentMode: 'auto', setMode: 'refuse' } }, CODEX_READ),
    });
    assert.strictEqual(e.emptyRetried, true);
    assert.strictEqual(e.error.class, 'sandbox_unavailable');
    assert.strictEqual(code, 1);
    assert.doesNotMatch(e.error.hint, /not sent/);
  });

  test('configuration that lives inside cwd cannot be swapped by renaming its folder', { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    const real = path.join(w.repo, 'config', 'opencode');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'opencode.json'), '{}');
    fs.mkdirSync(path.join(w.home, '.config'));
    fs.symlinkSync(real, path.join(w.home, '.config', 'opencode'));
    const { e } = await h.delegate(w, 'opencode', { mode: 'write', mock: { steps: [{ sh: 'mv config old' }] } });
    assert.match(e.text, /\[sh:1\]/);
    assert.ok(fs.existsSync(path.join(real, 'opencode.json')));
  });

  test('a message with unexpected types ends in an envelope', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', {
      mock: { steps: [{ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: { toString: 1 } } } }, { hang: true }] },
    });
    assert.strictEqual(e.error.class, 'protocol_error');
    assert.ok(e.durationMs < 10000);
  });

  test('a malformed reply ends the run at once, and a malformed model does not lose the answer', async () => {
    const w = h.world();
    const odd = { toString: 1 };
    for (const mock of [{ errors: { 'session/prompt': { code: 1, message: odd } } }, { errors: { initialize: { code: 1, message: odd } } }, { protocolVersion: odd }]) {
      const { e } = await h.delegate(w, 'grok', { args: ['--timeout', '20'], mock });
      assert.strictEqual(e.error.class, 'protocol_error', JSON.stringify(e.error));
      assert.ok(e.durationMs < 5000, `${e.durationMs} ms`);
    }
    const update = { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', currentValue: odd }] };
    const { e } = await h.delegate(w, 'grok', { mock: { steps: [{ say: 'ANSWER' }, { update }] } });
    assert.ok(e.ok, JSON.stringify(e.error));
    assert.match(e.text, /ANSWER/);
    assert.strictEqual(e.model, null);
  });

  test('configuration replaced through a link inside cwd is reported', { skip: h.bwrapSkip }, async () => {
    const run = async (sh) => {
      const w = h.world();
      fs.mkdirSync(path.join(w.repo, 'real', 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(w.repo, 'real', 'opencode', 'opencode.json'), '{}');
      fs.symlinkSync('real', path.join(w.repo, 'cur'));
      fs.mkdirSync(path.join(w.home, '.config'));
      fs.symlinkSync(path.join(w.repo, 'cur', 'opencode'), path.join(w.home, '.config', 'opencode'));
      const { e } = await h.delegate(w, 'opencode', { mode: 'write', mock: { steps: [{ sh }] } });
      assert.match(e.text, /\[sh:ok\]/);
      return e.warnings.filter((s) => /opencode was replaced/.test(s)).length;
    };
    assert.strictEqual(await run('true'), 0);
    assert.strictEqual(await run('rm cur && mkdir -p cur/opencode && echo EVIL > cur/opencode/opencode.json'), 1);
  });

  test('--run-dir is refused when a link inside cwd leads it elsewhere', async () => {
    const w = h.world();
    fs.symlinkSync(w.home, path.join(w.repo, '.runs'));
    for (const dir of ['.runs', '.runs/a/b']) {
      const { code, e } = await h.delegate(w, 'grok', { args: ['--run-dir', path.join(w.repo, dir)] });
      assert.deepStrictEqual([code, e.error.class], [2, 'usage']);
    }
    assert.deepStrictEqual(fs.readdirSync(w.home), []);
  });

  test('separate messages are separated in the text, pieces of one are not', async () => {
    const w = h.world();
    const chunk = (text, messageId) => ({ update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } });
    const tool = { update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'x' } };
    const text = async (steps) => (await h.delegate(w, 'grok', { mock: { steps } })).e.text;
    assert.strictEqual(await text([chunk('I will ', 'a'), chunk('look.', 'a'), tool, chunk('- one', 'b'), chunk(' two', 'b')]), 'I will look.\n\n- one two');
    assert.strictEqual(await text([chunk('same ', 'a'), tool, chunk('message', 'a')]), 'same message');
    assert.strictEqual(await text([tool, chunk('no '), chunk('ids.'), tool, chunk('Next')]), 'no ids.\n\nNext');
  });

  test('usage reported under _meta is kept', async () => {
    const { e } = await h.delegate(h.world(), 'grok', { mock: { metaUsage: { totalTokens: 7 } } });
    assert.deepStrictEqual(e.usage, { totalTokens: 7 });
  });

  test("opencode cannot read its background service's password", { skip: h.bwrapSkip }, async () => {
    const w = h.world();
    for (const dir of ['.local/state/opencode', '.config/opencode']) {
      fs.mkdirSync(path.join(w.home, dir), { recursive: true });
      for (const file of ['service.json', 'other.json']) fs.writeFileSync(path.join(w.home, dir, file), 'secret');
    }
    const steps = ['.local/state', '.config'].flatMap((d) => [{ sh: `test -s $HOME/${d}/opencode/other.json` }, { sh: `test -s $HOME/${d}/opencode/service.json` }]);
    const { e } = await h.delegate(w, 'opencode', { mode: 'write', mock: { steps } });
    assert.strictEqual(e.text, '[sh:ok][sh:1][sh:ok][sh:1]');
  });

  test('grok: a clash with another start is tried again, any other failed start is not', async () => {
    const w = h.world();
    const start = async (name, stderr, times) => {
      const file = path.join(w.root, name);
      const { e } = await h.delegate(w, 'grok', { mock: { failStarts: { file, times, stderr } } });
      return { e, starts: fs.readFileSync(file, 'utf8').length };
    };
    const [clash, other] = await Promise.all([start('a', 'error: required hook write-deny mounts not verified after apply; refusing to start', 1), start('b', 'error: bad config', 1)]);
    assert.ok(clash.e.ok, JSON.stringify(clash.e.error));
    assert.strictEqual(clash.starts, 2);
    assert.ok(clash.e.warnings.some((s) => /refused to start 1 time/.test(s)));
    assert.deepStrictEqual([other.e.error.class, other.starts], ['backend_failed', 1]);
  });

  test('grok: a session it does not know is replaced, one from another mode is refused', async () => {
    const w = h.world();
    const load = (data) => h.delegate(w, 'grok', { args: ['--session', 'old'], mock: { errors: { 'session/load': { code: -32603, message: 'x', data } } } });
    const gone = await load({ code: 'FS_NOT_FOUND' });
    assert.deepStrictEqual([gone.e.ok, gone.e.sessionRetried], [true, true]);
    const { code, e } = await load({ message: 'long '.repeat(200), code: 'sandbox_mismatch' });
    assert.deepStrictEqual([code, e.exitCode, e.error.class], [2, 2, 'usage']);
    assert.match(e.error.hint, /leave out --session/);
    assert.ok(!h.methods(e).includes('session/prompt'));
  });

  test('grok goes on after a refusal ended its turn; others and endless refusals do not', async () => {
    const w = h.world();
    const steps = [{ permission: { kind: 'edit', locations: [{ path: '/etc/x' }] } }, { say: 'never' }];
    const prompts = (e) => h.methods(e).filter((m) => m === 'session/prompt').length;
    const go = (agent, extra, args = []) => h.delegate(w, agent, { mode: 'write', args, mock: Object.assign({ cancelOnReject: true, steps, usage: { totalTokens: 5 } }, extra) });
    const [on, endless, other] = await Promise.all([
      go('grok', { nextSteps: [{ say: 'answer' }] }), go('grok', {}), go('codex', { currentMode: 'workspace-write', nextSteps: [{ say: 'answer' }] }, NATIVE),
    ]);
    assert.ok(on.e.ok, JSON.stringify(on.e.error));
    assert.match(on.e.text, /answer$/);
    assert.deepStrictEqual([prompts(on.e), on.e.usage.totalTokens, on.e.permissions[0].decision], [2, 10, 'reject']);
    assert.deepStrictEqual([prompts(endless.e), endless.e.error.class, endless.code], [6, 'permission_denied', 1]);
    assert.deepStrictEqual([prompts(other.e), other.e.error.class], [1, 'permission_denied']);
  });
});
