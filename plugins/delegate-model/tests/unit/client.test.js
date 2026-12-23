'use strict';

/** runSession against the mock agent, with no sandbox. */

const { describe, test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../../scripts/lib');
const { runSession } = require('../../scripts/core/client');

const MOCK = path.join(__dirname, '..', 'mocks', 'mock-acp-agent.js');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-client-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
process.setMaxListeners(0);

let n = 0;
async function run(mock, extra) {
  const rawLog = path.join(base, `raw${n++}.log`);
  const res = await runSession(
    Object.assign(
      {
        file: process.execPath,
        argv: [MOCK],
        env: { PATH: process.env.PATH, MOCK_CONFIG: JSON.stringify(mock || {}) },
        cwd: base,
        brief: 'hi',
        session: null,
        model: null,
        expectMode: null,
        decidePermission: () => ({ response: { outcome: { outcome: 'selected', optionId: 'allow-once' } }, decision: 'allow', reason: 'test', tool: 't', kind: 'edit' }),
        timeoutMs: 10000,
        rawLog,
        probeOnly: false,
      },
      extra
    )
  );
  const log = fs.existsSync(rawLog) ? fs.readFileSync(rawLog, 'utf8') : '';
  res.sent = log.split('\n').filter((l) => l.startsWith('[stdin] ')).map((l) => JSON.parse(l.slice(8)));
  res.methods = res.sent.map((m) => m.method).filter(Boolean);
  return res;
}

const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } };
const modeUpdate = (currentModeId) => ({ sessionUpdate: 'current_mode_update', currentModeId });
function noPrompt(r, cls) {
  assert.strictEqual(r.error && r.error.class, cls, JSON.stringify(r.error));
  assert.ok(!r.methods.includes('session/prompt'), 'a prompt was sent');
}

describe('client', { concurrency: 8 }, () => {
  test('handshake, prompt and report', async () => {
    const r = await run({ usage: { inputTokens: 3 }, steps: [{ say: 'a' }, { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } } }, { update: { sessionUpdate: 'usage_update', used: 1, size: 9, cost: { amount: 0, currency: 'USD' } } }, { say: 'b' }] });
    assert.deepStrictEqual([r.ok, r.text, r.sessionId, r.stopReason, r.exitCode, r.timedOut], [true, 'ab', 'mock-sess-1', 'end_turn', 0, false]);
    assert.deepStrictEqual(r.usage, { used: 1, size: 9, inputTokens: 3 });
    assert.strictEqual(r.costUsd, 0);
    assert.strictEqual(r.model, null);
    assert.deepStrictEqual(r.methods, ['initialize', 'session/new', 'session/prompt']);
    assert.deepStrictEqual(r.sent[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  });

  test('agentInfo comes from _meta when there is no agentInfo, else null', async () => {
    assert.deepStrictEqual((await run({ agentInfo: null, meta: { agentVersion: '1.2' } })).agentInfo, { name: null, version: '1.2' });
    assert.strictEqual((await run({ agentInfo: null })).agentInfo, null);
  });

  test('a cost in another currency is not reported as USD', async () => {
    const r = await run({ steps: [{ say: 'a' }, { update: { sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 5, currency: 'EUR' } } }] });
    assert.strictEqual(r.costUsd, null);
  });

  test('probeOnly sends no prompt', async () => {
    const r = await run({}, { probeOnly: true });
    assert.deepStrictEqual([r.ok, r.methods], [true, ['initialize', 'session/new']]);
  });

  test('mode is set and checked, by modes or by config option', async () => {
    const byModes = await run({}, { expectMode: 'plan' });
    assert.deepStrictEqual([byModes.ok, byModes.modeId], [true, 'plan']);
    assert.ok(byModes.methods.includes('session/set_mode'));
    const byOption = await run({ modes: null, modeOption: true }, { expectMode: 'plan' });
    assert.deepStrictEqual([byOption.ok, byOption.modeId], [true, 'plan']);
    assert.ok(byOption.methods.includes('session/set_config_option'));
    const already = await run({ currentMode: 'plan' }, { expectMode: 'plan' });
    assert.ok(!already.methods.includes('session/set_mode'));
  });

  test('mode refused, ignored or unreported stops before the prompt', async () => {
    noPrompt(await run({ setMode: 'refuse' }, { expectMode: 'plan' }), 'sandbox_unavailable');
    noPrompt(await run({ modes: null, modeOption: true, setMode: 'ignore' }, { expectMode: 'plan' }), 'sandbox_unavailable');
    noPrompt(await run({ modes: null }, { expectMode: 'plan' }), 'sandbox_unavailable');
  });

  test('an agent saying it kept its old mode just before answering set_mode is believed', async () => {
    noPrompt(await run({ setMode: 'revert-before' }, { expectMode: 'plan' }), 'sandbox_unavailable');
  });

  test('an agent saying it kept its old mode just after answering set_mode is believed', async () => {
    noPrompt(await run({ setMode: 'revert-after' }, { expectMode: 'plan' }), 'sandbox_unavailable');
  });

  test('a mode change announced right after session/new is not lost', async () => {
    noPrompt(await run({ currentMode: 'plan', afterNew: [modeUpdate('bypass')], setMode: 'refuse' }, { expectMode: 'plan' }), 'sandbox_unavailable');
  });

  test('leaving the mode mid-run cancels, and later requests are not approved', async () => {
    const r = await run(
      { steps: [{ mode: 'bypass' }, { permission: { kind: 'edit', title: 'e' } }] },
      { expectMode: 'plan' }
    );
    assert.strictEqual(r.error.class, 'sandbox_unavailable');
    assert.ok(r.methods.includes('session/cancel'));
    assert.deepStrictEqual(r.permissions, []);
  });

  test('leaving the mode through a config option update is noticed', async () => {
    const r = await run({ modeOption: true, steps: [{ configMode: 'bypass' }, { say: 'x' }] }, { expectMode: 'plan' });
    assert.strictEqual(r.error && r.error.class, 'sandbox_unavailable');
  });

  test('model: accepted, refused, absent, legacy', async () => {
    const want = { model: 'mock-large' };
    const ok = await run({ modelOption: 'accept' }, want);
    assert.deepStrictEqual([ok.ok, ok.model], [true, 'mock-large']);
    const refused = await run({ modelOption: 'refuse' }, want);
    noPrompt(refused, 'model_unavailable');
    assert.match(refused.error.message, /mock-default, mock-large/);
    noPrompt(await run({}, want), 'model_unavailable');
    const legacy = await run({ legacyModels: true }, want);
    assert.deepStrictEqual([legacy.ok, legacy.model, legacy.methods.includes('session/set_model')], [true, 'mock-large', true]);
    noPrompt(await run({ legacyModels: true, setModel: 'refuse' }, want), 'model_unavailable');
  });

  test('model: what the agent reports wins, with a warning', async () => {
    const r = await run({ modelOption: 'ignore' }, { model: 'mock-large' });
    assert.strictEqual(r.model, 'mock-default');
    assert.ok(r.warnings.some((s) => /mock-large/.test(s) && /mock-default/.test(s)));
    assert.strictEqual((await run({ modelOption: 'accept' })).model, 'mock-default');
  });

  test('session/load: history is not the answer', async () => {
    const r = await run({}, { session: 'mock-sess-1' });
    assert.deepStrictEqual([r.text, r.sessionRetried, r.methods], ['OK', false, ['initialize', 'session/load', 'session/prompt']]);
  });

  test('session/load without the capability starts a new session', async () => {
    const r = await run({ loadSession: false }, { session: 'mock-sess-1' });
    assert.deepStrictEqual([r.ok, r.sessionRetried, r.methods.includes('session/load')], [true, true, false]);
    assert.ok(r.warnings.length);
  });

  test('every unknown-session phrase and code falls back to a new session', async () => {
    const errors = [
      'unknown session for this workspace',
      'invalid session token supplied',
      'session not found on server',
      'no rollout found for id abc123',
      'session get failed: 500',
      'no session id or title matched "xyz"',
    ].map((message) => ({ code: -32603, message }));
    errors.push({ code: -32602, message: 'Invalid params' }, { code: -32002, message: 'Resource not found' });
    await Promise.all(
      errors.map(async (error) => {
        const r = await run({ errors: { 'session/load': error } }, { session: 'old' });
        assert.deepStrictEqual([r.ok, r.sessionRetried, r.text], [true, true, 'OK'], error.message);
      })
    );
  });

  test('other session/load errors are not retried', async () => {
    const r = await run({ errors: { 'session/load': { code: -32603, message: 'disk on fire' } } }, { session: 'old' });
    noPrompt(r, 'backend_failed');
    assert.ok(!r.methods.includes('session/new'));
  });

  test('errors are classified', async () => {
    const of = async (code, message) => (await run({ errors: { 'session/new': { code, message } } })).error.class;
    assert.strictEqual(await of(-32000, 'Authentication required'), 'auth_required');
    assert.strictEqual(await of(-32603, '429 too many requests'), 'quota_exceeded');
    assert.strictEqual(await of(-32603, 'please login'), 'backend_failed');
    assert.strictEqual(await of(-32000, 'Server busy'), 'backend_failed');
  });

  test('protocol problems', async () => {
    noPrompt(await run({ protocolVersion: 0 }), 'protocol_error');
    noPrompt(await run({ sessionId: 'x', errors: {}, silent: ['initialize'] }, { timeoutMs: 400 }), 'timeout');
  });

  test('a missing program is backend_failed', async () => {
    const r = await run({}, { file: path.join(base, 'nothing') });
    assert.strictEqual(r.error.class, 'backend_failed');
    assert.notStrictEqual(r.exitCode, 0);
  });

  test('exit before reply keeps the exit code and stderr', async () => {
    const r = await run({ stderr: 'boom happened', steps: [{ exit: 3 }] });
    assert.deepStrictEqual([r.error.class, r.exitCode], ['backend_failed', 3]);
    assert.match(r.stderr, /boom happened/);
    assert.strictEqual((await run({ steps: [{ exit: 0 }] })).ok, false);
  });

  test('noise, split characters and subagent text', async () => {
    const r = await run({ noise: true, steps: [{ splitSay: '€ ünï 😀' }, { subagent: 'sub' }] });
    assert.deepStrictEqual([r.ok, r.text], [true, '€ ünï 😀']);
  });

  test('empty answer and other stop reasons', async () => {
    const empty = await run({ steps: [] });
    assert.deepStrictEqual([empty.ok, empty.text], [true, '']);
    for (const stopReason of ['max_tokens', 'refusal']) {
      const r = await run({ stopReason });
      assert.deepStrictEqual([r.ok, r.stopReason, r.error.class], [false, stopReason, 'backend_failed']);
    }
  });

  test('permission requests: answered, recorded, and cancelled when the check fails', async () => {
    const steps = [{ permission: { kind: 'edit', title: 'e' } }];
    const ok = await run({ steps });
    assert.strictEqual(ok.text, '[perm edit:allow-once]');
    assert.deepStrictEqual(ok.permissions, [{ tool: 't', kind: 'edit', decision: 'allow', reason: 'test' }]);
    const broken = await run({ steps }, { decidePermission: () => { throw new Error('bug'); } });
    assert.strictEqual(broken.text, '[perm edit:cancelled]');
    assert.strictEqual(broken.permissions[0].decision, 'cancel');
  });

  test('unknown agent requests get method not found', async () => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'fs/read_text_file', params: {} }) + '\n';
    const r = await run({ steps: [{ raw }, { sleep: 50 }, { say: 'OK' }] });
    assert.strictEqual(r.sent.find((m) => m.id === 77).error.code, -32601);
    assert.strictEqual(r.ok, true);
  });

  test('timeout sends session/cancel', async () => {
    const r = await run({ onCancel: 'stop', steps: [{ hang: true }] }, { timeoutMs: 500 });
    assert.deepStrictEqual([r.error.class, r.timedOut, r.ok], ['timeout', true, false]);
    assert.ok(r.methods.includes('session/cancel'));
  });

  test('an agent that ignores cancel and SIGTERM is killed', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
    const pidFile = path.join(base, 'stubborn.pid');
    const r = await run({ pidFile, ignoreSigterm: true, steps: [{ hang: true }] }, { timeoutMs: 500 });
    assert.strictEqual(r.error.class, 'timeout');
    assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0));
  });
});

// Outside the suite: its tests run at the same time in this process, and there is one current agent per process.
test('no agent is current once a run has ended', async () => {
  await run({ steps: [{ say: 'OK' }] });
  assert.strictEqual(lib.getActiveChild(), null);
});
