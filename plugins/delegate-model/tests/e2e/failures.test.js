'use strict';

/** How failures are classified, and that no process is left behind. */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const EXTERNAL = ['--sandbox', 'external'];
const rpc = (method, code, message) => ({ errors: { [method]: { code, message } } });

async function fails(mock, cls, code = 1, args = []) {
  const w = h.world();
  const r = await h.delegate(w, 'grok', { args: EXTERNAL.concat(args), mock });
  assert.deepStrictEqual([r.code, r.e.error.class], [code, cls], JSON.stringify(r.e.error));
  assert.ok(r.e.error.message && r.e.error.hint);
  return r.e;
}

describe('failures', { concurrency: 8, skip: h.posixSkip }, () => {
  test('-32000 Authentication required', async () => {
    const e = await fails(rpc('session/new', -32000, 'Authentication required'), 'auth_required');
    assert.match(e.error.hint, /login|XAI_API_KEY/);
  });

  test('401 wording on session/load is auth_required, not an unknown session', async () => {
    const mock = rpc('session/load', -32603, "Couldn't start session: unauthorized (401)");
    const e = await fails(mock, 'auth_required', 1, ['--session', 'abc']);
    assert.strictEqual(e.sessionRetried, false);
  });

  test('the bare word login is not auth_required', async () => {
    await fails(rpc('session/new', -32603, 'the login module crashed'), 'backend_failed');
  });

  test('quota', async () => {
    await fails({ steps: [{ error: { code: -32603, message: 'Your workspace is out of credits.' } }] }, 'quota_exceeded');
  });

  test('quota wording in the answer or in stderr is not an error', async () => {
    const w = h.world();
    const mock = { stderr: 'failed to restore session cache; recovered. 401 quota', steps: [{ say: 'The quota and rate limit for login is fine.' }] };
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock });
    assert.deepStrictEqual([e.ok, e.text], [true, 'The quota and rate limit for login is fine.']);
    assert.match(e.stderrTail, /recovered/);
  });

  test('protocolVersion mismatch', async () => {
    const e = await fails({ protocolVersion: 2 }, 'protocol_error');
    assert.ok(!h.methods(e).includes('session/new'));
  });

  test('non-JSON noise and split multi-byte characters do not matter', async () => {
    const w = h.world();
    const mock = { noise: true, steps: [{ splitSay: 'héllo ✓ 日本' }, { raw: 'garbage\n' }, { subagent: 'NOT MINE' }] };
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, mock });
    assert.deepStrictEqual([e.ok, e.text], [true, 'héllo ✓ 日本']);
    assert.match(fs.readFileSync(e.rawLog, 'utf8'), /\[stdout-nonjson\] this is not json/);
  });

  test('exit before reply', async () => {
    const e = await fails({ steps: [{ say: 'partial' }, { exit: 7 }] }, 'backend_failed');
    assert.deepStrictEqual([e.exitCode, e.text], [7, 'partial']);
  });

  test('a native sandbox that cannot start is sandbox_unavailable', { skip: process.platform === 'win32' }, async () => {
    const w = h.world();
    fs.writeFileSync(path.join(w.bin, 'grok'), '#!/bin/sh\necho "error: cannot apply sandbox profile" >&2\nexit 1\n', { mode: 0o755 });
    const { code, e } = await h.delegate(w, 'grok');
    assert.deepStrictEqual([code, e.error.class], [2, 'sandbox_unavailable']);
    assert.match(e.error.message, /cannot apply sandbox/);
  });

  for (const stopReason of ['max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) {
    test(`stop reason ${stopReason}`, async () => {
      const e = await fails({ stopReason }, 'backend_failed');
      assert.ok(e.error.message.includes(stopReason));
    });
  }

  test('timeout: cancel is sent, the agent is gone', async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const mock = { pidFile, onCancel: 'stop', steps: [{ say: 'part' }, { hang: true }] };
    const { code, e } = await h.delegate(w, 'grok', { args: EXTERNAL.concat('--timeout', '1'), mock });
    assert.deepStrictEqual([code, e.error.class, e.timedOut, e.text], [1, 'timeout', true, 'part']);
    assert.ok(h.methods(e).includes('session/cancel'));
    assert.ok(!h.alive(Number(fs.readFileSync(pidFile, 'utf8'))));
  });

  test('timeout: an agent that ignores cancel is stopped anyway; DELEGATE_TIMEOUT_SECS applies', async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL, env: { DELEGATE_TIMEOUT_SECS: '1' }, mock: { pidFile, steps: [{ hang: true }] } });
    assert.deepStrictEqual([e.error.class, e.timedOut], ['timeout', true]);
    assert.ok(!h.alive(Number(fs.readFileSync(pidFile, 'utf8'))));
  });

  test('timeout during the handshake', async () => {
    const e = await fails({ silent: ['initialize'] }, 'timeout', 1, ['--timeout', '0.5']);
    assert.strictEqual(e.timedOut, true);
  });

  test('a very large --timeout does not expire at once', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL.concat('--timeout', '3000000'), mock: { steps: [{ sleep: 100 }, { say: 'OK' }] } });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
  });

  test('a background grandchild is killed and does not hold the run open', async () => {
    const w = h.world();
    const { e } = await h.delegate(w, 'grok', { args: EXTERNAL.concat('--timeout', '20'), mock: { steps: [{ grandchild: { holdStdout: true } }] } });
    assert.strictEqual(e.ok, true, JSON.stringify(e.error));
    const pid = Number(/grandchild (\d+)/.exec(e.text)[1]);
    assert.ok(await h.until(() => !h.alive(pid), 2000), 'grandchild still running');
    assert.ok(e.durationMs < 10000);
  });

  test('SIGTERM to delegate.js stops the agent', async () => {
    const w = h.world();
    const pidFile = path.join(w.root, 'pid');
    const running = h.exec(w, h.DELEGATE, ['grok', '--mode', 'read', '--cwd', w.repo, ...EXTERNAL, '--', 'x'], {
      mock: { pidFile, steps: [{ hang: true }] },
    });
    assert.ok(await h.until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 10000));
    running.child.kill('SIGTERM');
    const r = await running;
    assert.strictEqual(r.code, 143);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(await h.until(() => !h.alive(pid), 3000), 'agent still running');
  });
});
