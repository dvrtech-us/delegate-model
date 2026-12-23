'use strict';

/**
 * How to start each known agent over ACP, and what its own sandbox means.
 *
 * `testedOn` lists the platforms where that agent passed tests/SMOKE.md with real prompts; `tested` says so for this one.
 * Beyond the design contract, a preset may carry:
 *   protectedPaths      files and folders inside statePaths that must stay read-only. They hold hooks, rules
 *                       and settings the agent would load, unsandboxed, the next time it is started.
 *   readPaths           the agent's own configuration outside statePaths: visible under bwrap, never writable.
 *   hiddenPaths         files in the folders above that the agent must not read, under bwrap.
 *   startClash          error text that means: it did not start because another copy was starting. Tried again.
 *   refusalEndsTurn     it drops its turn when a request is refused; the client asks it to go on.
 *   watchedJson         state files that also hold settings; tripwire.js reports changes to the picked keys.
 *   approvalsEscalate   under the agent's own sandbox, an approval means "run this outside the sandbox".
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const home = (...p) => path.join(process.env.HOME || os.homedir(), ...p);
const fromEnv = (name, ...fallback) => {
  const v = process.env[name];
  return v && path.isAbsolute(v) ? v : home(...fallback);
};
const under = (root, names) => names.map((n) => path.join(root, n));
const canSandbox = () => process.platform === 'linux' || process.platform === 'darwin';

/** Flags that switch off a sandbox or approvals in more than one agent. */
const COMMON_FORBIDDEN = [
  /^--?(yolo|always-approve|allow-all|allow-all-tools|allow-all-paths|trust-all-tools|full-auto)(=|$)/i,
  /^--(dangerously|allow-dangerously)-/i,
  /^--(sandbox|no-sandbox|permission-mode|approval-mode|approval-policy|ask-for-approval)(=|$)/i,
];

function define(p) {
  const testedOn = p.testedOn || [];
  return Object.assign(
    {
      testedOn,
      tested: testedOn.includes(process.platform),
      args: () => [],
      env: () => ({}),
      ownEnv: [],
      native: null,
      expectMode: () => null,
      statePaths: [],
      protectedPaths: [],
      readPaths: [],
      hiddenPaths: [],
      startClash: null,
      refusalEndsTurn: false,
      watchedJson: [],
      approvalsEscalate: false,
      forbiddenArgs: COMMON_FORBIDDEN,
      authHint: () => `sign in with the ${p.bin} program in a terminal, then try again`,
    },
    p
  );
}

function grok() {
  const root = fromEnv('GROK_HOME', '.grok');
  // Grok refuses to start when these profiles cannot be enforced, except on Windows, where nothing enforces them.
  const native = canSandbox() ? { read: 'read-only', write: 'workspace' } : null;
  return define({
    name: 'grok',
    testedOn: ['linux'],
    title: 'Grok',
    bin: 'grok',
    native,
    // --no-leader: a shared leader process would run tools outside this sandbox.
    args: ({ mode, sandbox }) => ['--sandbox', sandbox === 'native' && native ? native[mode] : 'off', 'agent', '--no-leader', 'stdio'],
    ownEnv: ['XAI_API_KEY'],
    statePaths: [root],
    // Grok sometimes replaces managed_config.toml. Another one starting then finds its mount of that file gone and refuses.
    refusalEndsTurn: true,
    startClash: /hook write-deny|background service exited during startup/,
    protectedPaths: under(root, [
      'config.toml', 'managed_config.toml', 'requirements.toml', 'sandbox.toml', 'trusted_folders.toml', 'mcp.json', 'lsp.json',
      'hooks', 'hooks-paths', 'rules', 'agents', 'roles', 'skills', 'commands', 'installed-plugins', 'bin', 'downloads', 'runtime', 'AGENTS.md',
    ]),
    forbiddenArgs: COMMON_FORBIDDEN.concat([/^--(leader|leader-socket|allow|allowedTools|allowed-tools|add-dir|cwd|agent-profile|plugin-dir|agents)(=|$)/]),
    installHint: 'install the Grok CLI and put it on PATH: https://x.ai',
    authHint: ({ headless }) => (headless ? 'set XAI_API_KEY, or run `grok login` in a terminal' : 'run `! grok login`'),
  });
}

function codex() {
  const root = fromEnv('CODEX_HOME', '.codex');
  const native = canSandbox() ? { read: 'read-only', write: 'workspace-write' } : null;
  // `external-sandbox` turns off Codex's own sandbox but still asks about commands, so approvals stay a second layer.
  const modeId = ({ mode, sandbox }) => (sandbox === 'native' && native ? native[mode] : 'external-sandbox');
  return define({
    name: 'codex',
    testedOn: ['linux'],
    title: 'Codex',
    bin: 'codex-acp',
    native,
    approvalsEscalate: true,
    env: (c) => {
      const isNative = c.sandbox === 'native' && native;
      const config = { check_for_update_on_startup: false };
      if (isNative) config.sandbox_mode = native[c.mode];
      const env = { INITIAL_AGENT_MODE: modeId(c), CODEX_CONFIG: JSON.stringify(config) };
      env.CODEX_ACP_EXTERNAL_SANDBOX = isNative ? 'false' : 'true';
      return env;
    },
    expectMode: modeId,
    ownEnv: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
    statePaths: [root],
    protectedPaths: under(root, ['config.toml', 'hooks.json', 'hooks', 'rules', 'skills', 'prompts', 'plugins', 'packages', 'AGENTS.md', 'AGENTS.override.md']),
    forbiddenArgs: COMMON_FORBIDDEN.concat([/^(-c|--config|-s|-a|--profile|-p)(=|$)/, /sandbox_(mode|workspace_write)|approval_policy/]),
    installHint: 'install the Codex ACP adapter: npm i -g @agentclientprotocol/codex-acp',
    authHint: ({ headless }) => (headless ? 'set CODEX_API_KEY, or run `codex login --device-auth`' : 'run `! codex login`'),
  });
}

/** What in .claude.json can start programs or skip questions. Empty values are dropped: Claude adds them itself. */
function claudeSettings(json) {
  const keep = (o, keys) => {
    const out = {};
    for (const k of keys) {
      const v = o && o[k];
      if (v && (typeof v !== 'object' || Object.keys(v).length)) out[k] = v;
    }
    return out;
  };
  const projects = Object.entries(json.projects || {})
    .map(([dir, p]) => [
      dir,
      keep(p, ['mcpServers', 'allowedTools', 'enabledMcpjsonServers', 'enableAllProjectMcpServers', 'hasTrustDialogAccepted', 'hasClaudeMdExternalIncludesApproved']),
    ])
    .filter(([, p]) => Object.keys(p).length)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return [keep(json, ['mcpServers']), projects];
}

function claude() {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  const root = custom && path.isAbsolute(custom) ? custom : home('.claude');
  return define({
    name: 'claude',
    testedOn: ['linux'],
    title: 'Claude Code',
    bin: 'claude-agent-acp',
    // Claude's session modes are approval rules, not an OS sandbox, so there is no native kind.
    // `default` asks before edits and commands; without this the adapter starts in `auto`.
    expectMode: () => 'default',
    ownEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    statePaths: [root].concat(root === home('.claude') ? [home('.claude.json')] : []),
    protectedPaths: under(root, [
      'settings.json', 'settings.local.json', 'CLAUDE.md', 'hooks', 'rules', 'agents', 'skills', 'commands', 'plugins', 'output-styles', 'keybindings.json',
    ]),
    watchedJson: [{ path: root === home('.claude') ? home('.claude.json') : path.join(root, '.claude.json'), pick: claudeSettings }],
    installHint: 'install the Claude ACP adapter: npm i -g @agentclientprotocol/claude-agent-acp',
    authHint: ({ headless }) =>
      headless ? 'set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY' : 'run `! claude auth login`',
  });
}

function opencode() {
  return define({
    name: 'opencode',
    testedOn: ['linux'],
    title: 'OpenCode',
    bin: 'opencode',
    args: () => ['acp'],
    // OpenCode allows every tool by default and has no OS sandbox. `plan` blocks its edit tool, not its shell.
    expectMode: ({ mode }) => (mode === 'read' ? 'plan' : 'build'),
    // Read-only: plugins and rules in it load on the next start.
    readPaths: [path.join(fromEnv('XDG_CONFIG_HOME', '.config'), 'opencode')],
    statePaths: [
      path.join(fromEnv('XDG_DATA_HOME', '.local', 'share'), 'opencode'),
      path.join(fromEnv('XDG_STATE_HOME', '.local', 'state'), 'opencode'),
      path.join(fromEnv('XDG_CACHE_HOME', '.cache'), 'opencode'),
    ],
    // The address and password of OpenCode's background service, which runs commands outside our sandbox. `acp` starts
    // its own server and does not need them.
    hiddenPaths: [
      path.join(fromEnv('XDG_STATE_HOME', '.local', 'state'), 'opencode', 'service.json'),
      path.join(fromEnv('XDG_CONFIG_HOME', '.config'), 'opencode', 'service.json'),
    ],
    forbiddenArgs: COMMON_FORBIDDEN.concat([/^--(cwd|hostname|port|mdns|cors)(=|$)/]),
    installHint: 'npm i -g @opencode/cli',
    authHint: ({ headless }) => (headless ? 'pass the provider key with --pass-env NAME, or run `opencode auth login`' : 'run `! opencode auth login`'),
  });
}

/** Launch commands from the ACP registry. State folders are each agent's documented or usual home. */
function registry() {
  return [
    define({
      name: 'gemini', title: 'Gemini CLI', bin: 'gemini', args: () => ['--acp'],
      ownEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      statePaths: [home('.gemini')],
      protectedPaths: under(home('.gemini'), ['settings.json', 'GEMINI.md', 'extensions', 'commands', 'policies', 'skills', 'hooks', 'trustedFolders.json']),
      installHint: 'npm i -g @google/gemini-cli',
    }),
    define({
      name: 'copilot', title: 'GitHub Copilot CLI', bin: 'copilot', args: () => ['--acp'],
      ownEnv: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
      statePaths: [home('.copilot')],
      protectedPaths: under(home('.copilot'), ['config.json', 'mcp-config.json', 'agents', 'skills', 'hooks', 'copilot-instructions.md']),
      installHint: 'npm i -g @github/copilot',
    }),
    define({
      name: 'cursor', title: 'Cursor Agent', bin: 'cursor-agent', args: () => ['acp'],
      ownEnv: ['CURSOR_API_KEY'],
      statePaths: [home('.cursor'), path.join(fromEnv('XDG_CONFIG_HOME', '.config'), 'cursor')],
      protectedPaths: under(home('.cursor'), ['cli-config.json', 'mcp.json', 'hooks.json', 'hooks', 'rules', 'commands', 'agents', 'skills', 'plugins']),
      installHint: 'install the Cursor CLI: https://cursor.com/cli',
    }),
    define({
      name: 'goose', title: 'Goose', bin: 'goose', args: () => ['acp'],
      statePaths: [
        path.join(fromEnv('XDG_DATA_HOME', '.local', 'share'), 'goose'),
        path.join(fromEnv('XDG_STATE_HOME', '.local', 'state'), 'goose'),
      ],
      readPaths: [path.join(fromEnv('XDG_CONFIG_HOME', '.config'), 'goose')],
      installHint: 'install Goose: https://github.com/block/goose',
    }),
    define({
      name: 'qwen', title: 'Qwen Code', bin: 'qwen', args: () => ['--acp'],
      ownEnv: ['DASHSCOPE_API_KEY', 'OPENAI_API_KEY'],
      statePaths: [home('.qwen')],
      protectedPaths: under(home('.qwen'), ['settings.json', 'QWEN.md', 'extensions', 'commands', 'agents', 'skills', 'hooks']),
      installHint: 'npm i -g @qwen-code/qwen-code',
    }),
    define({
      name: 'kimi', title: 'Kimi CLI', bin: 'kimi', args: () => ['acp'],
      ownEnv: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
      statePaths: [home('.kimi')],
      protectedPaths: under(home('.kimi'), ['config.toml', 'config.json', 'mcp.json', 'skills', 'AGENTS.md']),
      installHint: 'install Kimi CLI: https://github.com/MoonshotAI/kimi-cli',
    }),
  ];
}

function listPresets() {
  return [grok(), codex(), opencode(), claude()].concat(registry());
}

function getPreset(name) {
  return listPresets().find((p) => p.name === name) || null;
}

function programName(word) {
  return path.basename(String(word).replace(/\\/g, '/')).replace(/\.(exe|cmd|bat|com)$/i, '');
}

/**
 * Any command line. A program we know lends its state folders, keys and environment, never its native sandbox:
 * the caller's arguments decide how it starts, so only an outer sandbox can be relied on.
 */
function customPreset(words) {
  const bin = words[0];
  const name = programName(bin);
  const known = listPresets().find((p) => p.bin === name);
  const guessed = /^[a-z0-9][a-z0-9_-]*$/i.test(name)
    ? [home(`.${name}`), home('.config', name), home('.local', 'share', name), home('.local', 'state', name), home('.cache', name)]
    : [];
  return define({
    name: 'acp',
    family: known ? known.name : null,
    title: `Custom (${name})`,
    bin,
    args: () => words.slice(1),
    env: known ? known.env : () => ({}),
    ownEnv: known ? known.ownEnv : [],
    statePaths: known ? known.statePaths : guessed.filter((p) => fs.existsSync(p)),
    protectedPaths: known ? known.protectedPaths : [],
    readPaths: known ? known.readPaths : [],
    hiddenPaths: known ? known.hiddenPaths : [],
    startClash: known ? known.startClash : null,
    refusalEndsTurn: known ? known.refusalEndsTurn : false,
    watchedJson: known ? known.watchedJson : [],
    installHint: 'install the agent, or give its full path in --agent',
    authHint: known ? known.authHint : () => `sign in with ${name} in a terminal, or pass its key with --pass-env NAME`,
  });
}

module.exports = { getPreset, listPresets, customPreset };
