'use strict';

/** Command line parsing for delegate.js. */

const fs = require('fs');
const path = require('path');
const lib = require('../lib');
const presets = require('./presets');

const SANDBOX_KINDS = ['auto', 'native', 'bwrap', 'external', 'off'];

const VALUE_FLAGS = {
  '--mode': 'mode',
  '--cwd': 'cwd',
  '--agent': 'agentRaw',
  '--model': 'model',
  '--session': 'session',
  '--timeout': 'timeout',
  '--brief-file': 'briefFile',
  '--extra-args': 'extraArgsRaw',
  '--run-dir': 'runDir',
  '--sandbox': 'sandbox',
  '--pass-env': 'passEnv',
};

function usage() {
  const names = presets.listPresets().map((p) => p.name).join('|');
  return [
    'Usage: delegate.js <agent> --mode read|write --cwd /abs [options] [-- brief]',
    '       delegate.js custom --agent "cmd [args…]" --mode read|write --cwd /abs [options] [-- brief]',
    '       delegate.js agents [--json]',
    '       delegate.js doctor <agent> --cwd /abs [options]',
    `Agents: ${names}`,
    'Options: --model ID --session ID --worktree [NAME] --timeout SECS --brief-file PATH',
    '         --sandbox auto|native|bwrap|external|off --pass-env NAME --extra-args "…" --run-dir PATH --dry-run',
  ].join('\n');
}

function parse(argv, env) {
  lib.setUsageText(usage);
  const args = argv.slice();
  const opts = {
    command: 'run',
    backend: null,
    preset: null,
    mode: null,
    cwd: null,
    agentRaw: null,
    model: null,
    session: null,
    worktreeRequested: false,
    worktreeName: null,
    timeout: null,
    briefFile: null,
    extraArgsRaw: '',
    runDir: null,
    sandbox: null,
    passEnv: [],
    dryRun: false,
    json: false,
    brief: '',
  };
  const fail = (message) => lib.failUsage(message, { backend: opts.backend, mode: opts.mode, cwd: opts.cwd });

  if (!args.length) fail('missing agent');
  if (args[0] === '-h' || args[0] === '--help') fail('help');
  if (args[0] === 'agents') {
    const rest = args.slice(1);
    if (rest.some((a) => a !== '--json')) fail(`unknown option: ${rest.find((a) => a !== '--json')}`);
    return Object.assign(opts, { command: 'agents', json: rest.length > 0 });
  }
  if (args[0] === 'doctor') {
    opts.command = 'doctor';
    opts.mode = 'read';
    args.shift();
  }
  const name = args.shift();
  if (!name || name.startsWith('-')) fail('missing agent');
  opts.backend = name === 'custom' ? 'acp' : name;
  if (name !== 'custom') {
    opts.preset = presets.getPreset(name);
    if (!opts.preset) fail(`unknown agent: ${name}`);
  }

  const words = [];
  let afterDashes = false;
  while (args.length) {
    const a = args.shift();
    if (a === '--') {
      opts.brief = args.splice(0).join(' ');
      afterDashes = true;
      break;
    }
    if (a === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (a === '--worktree' || a.startsWith('--worktree=')) {
      opts.worktreeRequested = true;
      const eq = a.slice('--worktree='.length);
      if (eq) opts.worktreeName = eq;
      else if (args.length && !args[0].startsWith('-')) opts.worktreeName = args.shift();
      else opts.worktreeName = 't' + lib.randHex(3);
      continue;
    }
    if (a === '--max-turns' || a.startsWith('--max-turns=')) {
      fail('--max-turns was removed: ACP has no turn limit. Use --timeout to bound a run.');
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const key = eq > 2 ? a.slice(0, eq) : a;
    const field = VALUE_FLAGS[key];
    if (field) {
      const value = eq > 2 ? a.slice(eq + 1) : args.shift();
      if (value == null || value === '') fail(`${key} requires a value`);
      if (field === 'passEnv') opts.passEnv.push(value);
      else opts[field] = value;
      continue;
    }
    if (a.startsWith('-')) fail(`unknown option: ${a}`);
    words.push(a);
  }

  if (opts.briefFile && (afterDashes || words.length)) {
    fail('--brief-file cannot be combined with a trailing/positional brief; pass only one');
  }
  if (opts.briefFile) {
    try {
      opts.brief = fs.readFileSync(opts.briefFile, 'utf8');
    } catch (err) {
      fail(`cannot read --brief-file: ${err.message}`);
    }
  } else if (words.length) {
    // Never drop half of a brief silently.
    if (opts.brief) fail('pass the brief either before or after --, not both');
    opts.brief = words.join(' ');
  }

  if (opts.mode !== 'read' && opts.mode !== 'write') fail('--mode read|write is required');
  if (!opts.cwd) fail('--cwd /abs is required');
  if (!path.isAbsolute(opts.cwd)) fail('--cwd must be an absolute path');
  if (opts.timeout != null) {
    opts.timeout = Number(opts.timeout);
    if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) fail('--timeout must be a positive number of seconds');
  }
  if (name === 'custom') {
    const agentWords = lib.splitShellWords(opts.agentRaw);
    if (!agentWords.length) fail('--agent "cmd [args…]" is required');
    opts.preset = presets.customPreset(agentWords);
  } else if (opts.agentRaw) {
    fail('--agent only goes with the custom agent');
  }
  opts.extraArgs = lib.splitShellWords(opts.extraArgsRaw);
  const bad = forbidden(opts.extraArgs, opts.preset.forbiddenArgs || []);
  if (bad) fail(`--extra-args may not contain ${bad}: it would change the sandbox or approvals. Use --sandbox or --mode.`);

  opts.sandbox = opts.sandbox || env.DELEGATE_SANDBOX || 'auto';
  if (!SANDBOX_KINDS.includes(opts.sandbox)) fail(`--sandbox must be one of ${SANDBOX_KINDS.join(', ')}`);
  const badName = opts.passEnv.find((n) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  if (badName) fail('--pass-env takes a variable name, not a value');

  if (opts.worktreeRequested) {
    if (env.DELEGATE_NO_WORKTREE === '1') fail('--worktree is turned off here (DELEGATE_NO_WORKTREE=1)');
    if (opts.command === 'doctor') fail('doctor does not take --worktree');
    if (/[\\/]/.test(opts.worktreeName) || opts.worktreeName === '.' || opts.worktreeName === '..') {
      fail('--worktree name must be a single path segment');
    }
  }
  return opts;
}

/** Test each word alone and joined to the next, so both `--x=y` and `--x y` are caught. */
function forbidden(words, patterns) {
  for (let i = 0; i < words.length; i++) {
    const forms = [words[i]];
    if (i + 1 < words.length) forms.push(`${words[i]} ${words[i + 1]}`);
    for (const form of forms) if (patterns.some((re) => new RegExp(re.source, re.flags.replace(/[gy]/g, '')).test(form))) return form;
  }
  return null;
}

module.exports = { parse, forbidden, usage };
