'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getPreset, listPresets, customPreset } = require('../../scripts/core/presets');

/** Presets read the environment when they are built. */
function withEnv(vars, fn) {
  const saved = Object.assign({}, process.env);
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
const isForbidden = (p, word) => p.forbiddenArgs.some((re) => re.test(word));

test('every preset has the contract shape, and only smoke-tested ones say so', () => {
  const all = listPresets();
  const names = all.map((p) => p.name);
  assert.deepStrictEqual(names.slice(0, 4).sort(), ['claude', 'codex', 'grok', 'opencode']);
  assert.strictEqual(new Set(names).size, names.length);
  for (const p of all) {
    assert.ok(p.title && p.bin && p.installHint, p.name);
    // Add a platform here only after tests/SMOKE.md passed there with the real program.
    assert.deepStrictEqual(p.testedOn, { grok: ['linux'], codex: ['linux'], claude: ['linux'], opencode: ['linux'] }[p.name] || [], p.name);
    assert.strictEqual(p.tested, p.testedOn.includes(process.platform), p.name);
    for (const mode of ['read', 'write']) {
      for (const sandbox of ['native', 'bwrap', 'external', 'off']) {
        const ctx = { mode, sandbox };
        assert.ok(Array.isArray(p.args(ctx)) && typeof p.env(ctx) === 'object', p.name);
        const m = p.expectMode(ctx);
        assert.ok(m === null || typeof m === 'string', p.name);
      }
    }
    assert.ok(p.authHint({ headless: true }) && p.authHint({ headless: false }), p.name);
    for (const s of p.statePaths.concat(p.protectedPaths)) assert.ok(path.isAbsolute(s), `${p.name}: ${s}`);
    for (const s of p.protectedPaths) assert.ok(p.statePaths.some((root) => s.startsWith(root + path.sep)), `${p.name}: ${s} is outside its state`);
    for (const word of ['--yolo', '--dangerously-skip-permissions', '--sandbox', '--sandbox=off', '--permission-mode=x', '--full-auto']) {
      assert.ok(isForbidden(p, word), `${p.name} allows ${word}`);
    }
  }
  assert.strictEqual(getPreset('nope'), null);
});

test('grok: the sandbox profile follows mode and kind, never a shared leader', () => {
  const g = getPreset('grok');
  const args = (mode, sandbox) => g.args({ mode, sandbox }).join(' ');
  if (g.native) {
    assert.strictEqual(args('read', 'native'), '--sandbox read-only agent --no-leader stdio');
    assert.strictEqual(args('write', 'native'), '--sandbox workspace agent --no-leader stdio');
  }
  for (const k of ['bwrap', 'external', 'off']) assert.strictEqual(args('write', k), '--sandbox off agent --no-leader stdio');
  assert.deepStrictEqual(g.ownEnv, ['XAI_API_KEY']);
  assert.ok(isForbidden(g, '--leader'));
});

test('codex: mode id, config and external-sandbox switch', () => {
  const c = getPreset('codex');
  assert.strictEqual(c.approvalsEscalate, true);
  if (c.native) {
    const read = c.env({ mode: 'read', sandbox: 'native' });
    assert.strictEqual(read.INITIAL_AGENT_MODE, 'read-only');
    assert.strictEqual(read.CODEX_ACP_EXTERNAL_SANDBOX, 'false');
    assert.deepStrictEqual(JSON.parse(read.CODEX_CONFIG), { check_for_update_on_startup: false, sandbox_mode: 'read-only' });
    assert.strictEqual(c.expectMode({ mode: 'write', sandbox: 'native' }), 'workspace-write');
  }
  const outer = c.env({ mode: 'write', sandbox: 'bwrap' });
  assert.deepStrictEqual([outer.INITIAL_AGENT_MODE, outer.CODEX_ACP_EXTERNAL_SANDBOX], ['external-sandbox', 'true']);
  assert.deepStrictEqual(JSON.parse(outer.CODEX_CONFIG), { check_for_update_on_startup: false });
  for (const w of ['-c', '--config=x', '-s', '-a', '-p', '--profile', 'sandbox_mode="x"', 'approval_policy="never"']) assert.ok(isForbidden(c, w), w);
});

test('claude and opencode have no native sandbox and pin their session mode', () => {
  const claude = getPreset('claude');
  const open = getPreset('opencode');
  assert.deepStrictEqual([claude.native, open.native], [null, null]);
  assert.strictEqual(claude.expectMode({ mode: 'write', sandbox: 'bwrap' }), 'default');
  assert.strictEqual(open.expectMode({ mode: 'read', sandbox: 'bwrap' }), 'plan');
  assert.strictEqual(open.expectMode({ mode: 'write', sandbox: 'bwrap' }), 'build');
  assert.deepStrictEqual(open.args({ mode: 'read', sandbox: 'bwrap' }), ['acp']);
});

test('state folders follow HOME and the relocation variables', () => {
  withEnv({ HOME: '/fake/home', CODEX_HOME: '/elsewhere/codex', GROK_HOME: 'relative', CLAUDE_CONFIG_DIR: '' }, () => {
    assert.deepStrictEqual(getPreset('codex').statePaths, ['/elsewhere/codex']);
    assert.deepStrictEqual(getPreset('grok').statePaths, ['/fake/home/.grok']);
    assert.deepStrictEqual(getPreset('claude').statePaths, ['/fake/home/.claude', '/fake/home/.claude.json']);
    assert.ok(getPreset('opencode').statePaths.every((p) => p.startsWith('/fake/home/') && !p.includes('.config')));
  });
});

test('custom: a known program lends state, keys and environment, never its native sandbox', () => {
  const p = customPreset(['/usr/local/bin/codex-acp', '--flag']);
  const codex = getPreset('codex');
  assert.deepStrictEqual([p.name, p.family, p.native], ['acp', 'codex', null]);
  assert.deepStrictEqual(p.args({}), ['--flag']);
  assert.deepStrictEqual([p.statePaths, p.ownEnv], [codex.statePaths, codex.ownEnv]);
  assert.strictEqual(p.expectMode({ mode: 'write', sandbox: 'bwrap' }), null);
});

test('custom: an unknown program gets only its own existing folders', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-preset-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.myagent'));
  withEnv({ HOME: home }, () => {
    const p = customPreset(['myagent', 'acp']);
    assert.deepStrictEqual([p.family, p.statePaths, p.ownEnv, p.bin], [null, [path.join(home, '.myagent')], [], 'myagent']);
    assert.deepStrictEqual(customPreset(['..']).statePaths, []);
    assert.ok(isForbidden(p, '--yolo'));
  });
});
