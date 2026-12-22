'use strict';

/**
 * Environment for the agent process: provider, cloud and forge credentials are
 * removed unless the preset owns them or the caller passed them through.
 */

/** Whole families, whatever the suffix. */
const FAMILY_RE = /^(AWS|AZURE|GOOGLE|GCLOUD|CLOUDSDK)_/;

/** Any vendor's key or token, recognised by its suffix. */
const SUFFIX_RE =
  /_(API_KEY|APIKEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|OAUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|SECRET_ACCESS_KEY|CLIENT_SECRET|PRIVATE_KEY)$/;

/** Known providers and forges, with the shorter suffixes they use. */
const VENDOR_RE =
  /^(ANTHROPIC|OPENAI|CODEX|XAI|GROK|GEMINI|OPENROUTER|MISTRAL|GROQ|DEEPSEEK|COHERE|TOGETHER|PERPLEXITY|FIREWORKS|CEREBRAS|MOONSHOT|KIMI|DASHSCOPE|ZAI|ZHIPU|REPLICATE|HF|HUGGINGFACE|HUGGING_FACE_HUB|GITHUB|GH|GH_ENTERPRISE|GITHUB_ENTERPRISE|GITLAB|BITBUCKET|NPM|NODE_AUTH|PYPI|TWINE|CARGO_REGISTRY|DIGITALOCEAN|CLOUDFLARE|VAULT|SENTRY|SLACK|STRIPE|TF_VAR)(_[A-Z0-9]+)*_(KEY|TOKEN|SECRET|PASSWORD|PAT|CREDENTIALS|HEADERS)$/;

const EXACT = new Set([
  'GH_TOKEN', 'HF_TOKEN', 'ARM_CLIENT_SECRET', 'CI_JOB_TOKEN', 'ACTIONS_RUNTIME_TOKEN',
  'DOCKER_AUTH_CONFIG', 'KUBECONFIG',
  // Handles to agents and helpers that will sign or hand out credentials.
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'VSCODE_GIT_ASKPASS_MAIN', 'VSCODE_GIT_ASKPASS_NODE', 'VSCODE_GIT_IPC_HANDLE', 'VSCODE_IPC_HOOK_CLI',
]);

const NO_SELF_UPDATE = {
  grok: { GROK_DISABLE_AUTOUPDATER: '1' },
  claude: { DISABLE_AUTOUPDATER: '1' },
  opencode: { OPENCODE_DISABLE_AUTOUPDATE: '1' },
  // codex has no switch of its own; its preset turns the check off in CODEX_CONFIG.
};

// Claude Code's provider selection, not markers of a parent session.
const CLAUDE_CONFIG_RE = /^CLAUDE_CODE_(USE|SKIP)_/;

function isCredential(upper) {
  return EXACT.has(upper) || FAMILY_RE.test(upper) || SUFFIX_RE.test(upper) || VENDOR_RE.test(upper);
}

function buildChildEnv({ preset, mode, sandbox, base, passEnv }) {
  const source = base || process.env;
  const name = preset && (preset.family || preset.name);
  // Upper-cased throughout: Windows variable names are case-insensitive.
  const keep = new Set([...((preset && preset.ownEnv) || []), ...(passEnv || [])].map((n) => n.toUpperCase()));
  const nestedClaude = name === 'claude' && Boolean(source.CLAUDECODE || source.CLAUDE_CODE_ENTRYPOINT);

  const env = {};
  const removed = [];
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const marker =
      nestedClaude && (upper === 'CLAUDECODE' || (upper.startsWith('CLAUDE_CODE_') && !CLAUDE_CONFIG_RE.test(upper)));
    if (!keep.has(upper) && (marker || isCredential(upper))) removed.push(key);
    else env[key] = value;
  }

  const depth = Number(source.DELEGATE_DEPTH);
  env.DELEGATE_DEPTH = String((Number.isFinite(depth) && depth > 0 ? depth : 0) + 1);

  if (preset && typeof preset.env === 'function') Object.assign(env, preset.env({ mode, sandbox }));
  Object.assign(env, NO_SELF_UPDATE[name]);
  // A caller who set OPENCODE_CONFIG_CONTENT chose that configuration; the preset must not replace it.
  if (source.OPENCODE_CONFIG_CONTENT !== undefined) env.OPENCODE_CONFIG_CONTENT = source.OPENCODE_CONFIG_CONTENT;

  return { env, removed: removed.sort() };
}

module.exports = { buildChildEnv };
