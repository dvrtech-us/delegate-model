'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildChildEnv } = require('../../scripts/core/env');

const preset = (over) => Object.assign({ name: 'custom', ownEnv: [], env: () => ({}) }, over);

const SECRETS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
  'XAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'GROQ_API_KEY', 'DEEPSEEK_API_KEY',
  'HF_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION',
  'AZURE_CLIENT_SECRET', 'GOOGLE_APPLICATION_CREDENTIALS', 'DOCKER_AUTH_CONFIG', 'SSH_AUTH_SOCK',
  'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'GIT_ASKPASS', 'SOMEVENDOR_API_KEY',
];
const HARMLESS = {
  HOME: '/h', PATH: '/bin', LANG: 'C', HTTP_PROXY: 'http://p', OPENAI_BASE_URL: 'http://x',
  CODEX_HOME: '/c', ANTHROPIC_MODEL: 'm', MAX_TOKEN: '5', GIT_AUTHOR_NAME: 'n', TERM: 'xterm',
};

test('strips credentials, keeps the rest, reports sorted names only', () => {
  const base = Object.assign({}, HARMLESS);
  for (const n of SECRETS) base[n] = 'sekret';
  const { env, removed } = buildChildEnv({ preset: preset(), mode: 'read', sandbox: 'bwrap', base });
  assert.deepStrictEqual(removed, [...SECRETS].sort());
  assert.ok(!JSON.stringify(removed).includes('sekret'));
  assert.deepStrictEqual(env, Object.assign({ DELEGATE_DEPTH: '1' }, HARMLESS));
  assert.strictEqual(base.OPENAI_API_KEY, 'sekret', 'base is not modified');
});

test('ownEnv and passEnv keep named variables', () => {
  const base = { XAI_API_KEY: 'a', GH_TOKEN: 'b', OPENAI_API_KEY: 'c' };
  const { env, removed } = buildChildEnv({
    preset: preset({ ownEnv: ['XAI_API_KEY'] }), base, passEnv: ['GH_TOKEN'],
  });
  assert.strictEqual(env.XAI_API_KEY, 'a');
  assert.strictEqual(env.GH_TOKEN, 'b');
  assert.deepStrictEqual(removed, ['OPENAI_API_KEY']);
});

test('increments depth and applies preset env with mode and sandbox', () => {
  const p = preset({ env: ({ mode, sandbox }) => ({ SEEN: `${mode}/${sandbox}` }) });
  const { env } = buildChildEnv({ preset: p, mode: 'write', sandbox: 'native', base: { DELEGATE_DEPTH: '2' } });
  assert.strictEqual(env.DELEGATE_DEPTH, '3');
  assert.strictEqual(env.SEEN, 'write/native');
});

test('turns off self-update for known agents only', () => {
  const get = (name) => buildChildEnv({ preset: preset({ name }), base: {} }).env;
  assert.strictEqual(get('grok').GROK_DISABLE_AUTOUPDATER, '1');
  assert.strictEqual(get('claude').DISABLE_AUTOUPDATER, '1');
  assert.strictEqual(get('opencode').OPENCODE_DISABLE_AUTOUPDATE, '1');
  assert.deepStrictEqual(get('custom'), { DELEGATE_DEPTH: '1' });
});

test("does not override the caller's OPENCODE_CONFIG_CONTENT", () => {
  const p = preset({ name: 'opencode', env: () => ({ OPENCODE_CONFIG_CONTENT: 'preset' }) });
  assert.strictEqual(buildChildEnv({ preset: p, base: {} }).env.OPENCODE_CONFIG_CONTENT, 'preset');
  const mine = buildChildEnv({ preset: p, base: { OPENCODE_CONFIG_CONTENT: 'mine' } });
  assert.strictEqual(mine.env.OPENCODE_CONFIG_CONTENT, 'mine');
});

test('drops Claude Code nesting markers only when launching claude', () => {
  const base = {
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_PLUGIN_DATA: '/d',
  };
  const p = preset({ name: 'claude', ownEnv: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  const claude = buildChildEnv({ preset: p, base });
  assert.deepStrictEqual(claude.removed, ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']);
  assert.strictEqual(claude.env.CLAUDE_CODE_OAUTH_TOKEN, 't');
  assert.strictEqual(claude.env.CLAUDE_CODE_USE_BEDROCK, '1');
  const other = buildChildEnv({ preset: preset({ name: 'grok' }), base });
  assert.deepStrictEqual(other.removed, ['CLAUDE_CODE_OAUTH_TOKEN']);
  assert.strictEqual(other.env.CLAUDECODE, '1');
});
