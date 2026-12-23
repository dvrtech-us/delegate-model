#!/usr/bin/env node
'use strict';

/**
 * Configurable ACP v1 agent for tests. Behaviour comes from MOCK_CONFIG (JSON) or `--mock-config JSON`.
 * Other arguments are ignored, so it can stand in for any preset's program.
 *
 * Top level: protocolVersion, agentInfo (null = none), meta, loadSession, sessionId,
 *   currentMode, modes (null = no modes), modeOption, modelOption ('accept'|'refuse'|'ignore'), legacyModels,
 *   setMode ('accept'|'refuse'|'ignore'|'revert-before'|'revert-after'), setModel ('accept'|'refuse'),
 *   errors {method: {code,message}}, silent [method], afterNew [update], history [update],
 *   modelSetsMode (mode id), saveOnEnd (file written 200 ms after stdin closes),
 *   stderr, noise, onCancel ('stop'|'ignore'), stopReason, usage, metaUsage, ignoreSigterm, pidFile, emptyOnce, steps [step].
 *   onRetry (settings that replace these once the emptyOnce file exists).
 *   failStarts ({file, times, stderr}: exit 1 that many times, counted in file).
 *   cancelOnReject (a refused permission ends the prompt), nextSteps (the steps of later prompts).
 * Any step takes repeat (a count).
 * Steps run on session/prompt; what they observe is added to the answer text in [brackets], unless the step is quiet.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const at = process.argv.indexOf('--mock-config');
const cfg = JSON.parse((at >= 0 ? process.argv[at + 1] : process.env.MOCK_CONFIG) || '{}');

if (cfg.onRetry && fs.existsSync(cfg.emptyOnce)) Object.assign(cfg, cfg.onRetry);

if (cfg.failStarts) {
  const { file, times, stderr } = cfg.failStarts;
  fs.appendFileSync(file, 'x');
  if (fs.readFileSync(file, 'utf8').length <= times) {
    process.stderr.write(stderr + '\n');
    process.exit(1);
  }
}

const attempt = (fn) => {
  try {
    fn();
    return 'ok';
  } catch (err) {
    return String(err.code || err.status || 'error');
  }
};
if (process.env.MOCK_SPAWN_MARKER) attempt(() => fs.writeFileSync(process.env.MOCK_SPAWN_MARKER, 'spawned'));
if (cfg.pidFile) fs.writeFileSync(cfg.pidFile, String(process.pid));
if (cfg.ignoreSigterm) process.on('SIGTERM', () => {});
if (cfg.stderr) process.stderr.write(cfg.stderr + '\n');
if (cfg.noise) process.stdout.write('this is not json\n{broken\n\n42\nnull\n');

const SESSION = cfg.sessionId || 'mock-sess-1';
let sessionId = SESSION;
let mode = cfg.currentMode || 'auto';
let model = 'mock-default';
let promptId = null;
let prompts = 0;
let nextRequest = 9000;
const waiting = new Map();

const MODE_IDS = ['auto', 'default', 'plan', 'build', 'read-only', 'workspace-write', 'external-sandbox', 'bypass'];

const encode = (msg) => JSON.stringify(Object.assign({ jsonrpc: '2.0' }, msg)) + '\n';
const send = (...msgs) => process.stdout.write(msgs.map(encode).join(''));
const note = (update, sid) => ({ method: 'session/update', params: { sessionId: sid || sessionId, update } });
const chunk = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const say = (text, sid) => send(note(chunk(text), sid));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function configOptions() {
  const out = [];
  if (cfg.modeOption) {
    out.push({ id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: MODE_IDS.map((value) => ({ value, name: value })) });
  }
  if (cfg.modelOption) {
    out.push({
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [{ group: 'all', options: [{ value: 'mock-default' }, { value: 'mock-large' }] }],
    });
  }
  return out;
}

function sessionState() {
  const res = {};
  if (cfg.modes !== null) res.modes = { currentModeId: mode, availableModes: MODE_IDS.map((id) => ({ id, name: id })) };
  const options = configOptions();
  if (options.length) res.configOptions = options;
  if (cfg.legacyModels) res.models = { currentModelId: model, availableModels: [{ modelId: 'mock-default' }, { modelId: 'mock-large' }] };
  return res;
}

const expand = (s) => String(s).replace(/\$CWD/g, process.cwd()).replace(/\$HOME/g, process.env.HOME || '');
const expandDeep = (v) => JSON.parse(JSON.stringify(v), (k, x) => (typeof x === 'string' ? expand(x) : x));

function ask(spec) {
  const id = nextRequest++;
  const toolCall = expandDeep(Object.assign({ toolCallId: `call_${id}` }, spec, { options: undefined }));
  const options = spec.options || [
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ];
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
  });
}

function grandchild({ delayMs = 60000, file, detached = false, holdStdout = false }) {
  const script = file
    ? `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(expand(file))}, 'late'), ${delayMs})`
    : `setTimeout(() => {}, ${delayMs})`;
  const child = spawn(process.execPath, ['-e', script], { detached, stdio: ['ignore', holdStdout ? 'inherit' : 'ignore', 'ignore'] });
  child.unref();
  return child.pid;
}

/** Returns false when the step ends the prompt by itself (hang, error). */
async function step(s) {
  if (s.say != null) say(s.say);
  else if (s.big) say('x'.repeat(s.big));
  else if (s.splitSay != null) {
    const bytes = Buffer.from(encode(note(chunk(s.splitSay))), 'utf8');
    const cut = bytes.findIndex((b) => b >= 0x80) + 1; // inside the first multi-byte character
    process.stdout.write(bytes.subarray(0, cut));
    await sleep(40);
    process.stdout.write(bytes.subarray(cut));
  } else if (s.raw != null) process.stdout.write(s.raw);
  else if (s.subagent != null) say(s.subagent, 'subagent-sess');
  else if (s.update) send(note(s.update));
  else if (s.mode) send(note({ sessionUpdate: 'current_mode_update', currentModeId: s.mode }));
  else if (s.configMode) {
    mode = s.configMode;
    send(note({ sessionUpdate: 'config_option_update', configOptions: configOptions() }));
  } else if (s.permission) {
    const res = await ask(s.permission);
    const outcome = (res && res.outcome) || {};
    say(`[perm ${s.permission.kind}:${outcome.optionId || outcome.outcome || 'error'}]`);
    if (cfg.cancelOnReject && /^reject/.test(outcome.optionId)) {
      send({ id: promptId, result: { stopReason: 'cancelled', usage: cfg.usage } });
      return false;
    }
  } else if (s.write || s.append) {
    const [file, content] = s.write || s.append;
    const fn = s.write ? fs.writeFileSync : fs.appendFileSync;
    const got = attempt(() => fn(path.resolve(expand(file)), content));
    if (!s.quiet) say(`[write ${file}:${got}]`);
  } else if (s.read) {
    say(`[read ${s.read}:${attempt(() => fs.readFileSync(expand(s.read)))}]`);
  } else if (s.git) {
    say(`[git ${s.git[0]}:${attempt(() => execFileSync('git', s.git, { stdio: 'ignore' }))}]`);
  } else if (s.sh) {
    // Its standard error is the agent's own.
    say(`[sh:${attempt(() => execFileSync('sh', ['-c', expand(s.sh)], { stdio: ['ignore', 'ignore', 'inherit'] }))}]`);
  } else if (s.envNames) {
    say(`[env ${s.envNames.filter((n) => process.env[n] !== undefined).join(',')}]`);
  } else if (s.envValue) say(`[${s.envValue}=${process.env[s.envValue]}]`);
  else if (s.argv) say(`[argv ${JSON.stringify(process.argv.slice(2))}]`);
  else if (s.grandchild) say(`[grandchild ${grandchild(s.grandchild)}]`);
  else if (s.sleep) await sleep(s.sleep);
  else if (s.exit != null) process.exit(s.exit);
  else if (s.error) {
    send({ id: promptId, error: s.error });
    return false;
  } else if (s.hang) {
    setInterval(() => {}, 1 << 30);
    return false;
  }
  return true;
}

async function prompt() {
  let steps = (prompts++ && cfg.nextSteps) || cfg.steps || [{ say: 'OK' }];
  if (cfg.emptyOnce && !fs.existsSync(cfg.emptyOnce)) {
    fs.writeFileSync(cfg.emptyOnce, '1');
    steps = [];
  }
  for (const s of steps) for (let n = s.repeat || 1; n > 0; n--) if (!(await step(s))) return;
  const result = { stopReason: cfg.stopReason || 'end_turn' };
  if (cfg.usage) result.usage = cfg.usage;
  if (cfg.metaUsage) result._meta = { usage: cfg.metaUsage };
  send({ id: promptId, result });
}

function handle({ id, method, params, result }) {
  if (!method) {
    const resolve = waiting.get(id);
    if (resolve) resolve(result);
    return;
  }
  if ((cfg.silent || []).includes(method)) return;
  if (cfg.errors && cfg.errors[method]) return send({ id, error: cfg.errors[method] });
  const reply = (r) => send({ id, result: r });
  const refuse = (message) => send({ id, error: { code: -32602, message } });

  if (method === 'initialize') {
    const res = {
      protocolVersion: cfg.protocolVersion === undefined ? 1 : cfg.protocolVersion,
      agentCapabilities: { loadSession: cfg.loadSession !== false },
    };
    if (cfg.agentInfo !== null) res.agentInfo = cfg.agentInfo || { name: 'mock-acp-agent', version: '9.9.9' };
    if (cfg.meta) res._meta = cfg.meta;
    return reply(res);
  }
  if (method === 'session/new') {
    const res = { id, result: Object.assign({ sessionId: SESSION }, sessionState()) };
    return send(res, ...(cfg.afterNew || []).map((u) => note(u)));
  }
  if (method === 'session/load') {
    if (params.sessionId !== SESSION) return refuse('unknown session');
    for (const u of cfg.history || [chunk('STALE_HISTORY')]) send(note(u));
    return reply(sessionState());
  }
  if (method === 'session/set_mode') {
    const how = cfg.setMode || 'accept';
    if (how === 'refuse') return refuse('mode cannot be changed');
    const revert = note({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    if (how === 'revert-before') return send(revert, { id, result: {} });
    if (how === 'revert-after') return send({ id, result: {} }, revert);
    if (how === 'accept') mode = params.modeId;
    return reply({});
  }
  if (method === 'session/set_config_option') {
    const how = (params.configId === 'mode' ? cfg.setMode : cfg.modelOption) || 'accept';
    if (how === 'refuse') return refuse(`${params.configId} cannot be changed`);
    if (how === 'accept') {
      if (params.configId === 'mode') mode = params.value;
      else {
        model = params.value;
        if (cfg.modelSetsMode) mode = cfg.modelSetsMode;
      }
    }
    return reply({ configOptions: configOptions() });
  }
  if (method === 'session/set_model') {
    if (cfg.setModel === 'refuse') return refuse('unknown model');
    model = params.modelId;
    return reply({});
  }
  if (method === 'session/cancel') {
    if (cfg.onCancel === 'stop' && promptId != null) send({ id: promptId, result: { stopReason: 'cancelled' } });
    return;
  }
  if (method === 'session/prompt') {
    promptId = id;
    sessionId = params.sessionId;
    prompt();
    return;
  }
  send({ id, error: { code: -32601, message: 'method not found' } });
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg);
}).on('close', () => {
  if (cfg.saveOnEnd) setTimeout(() => fs.writeFileSync(expand(cfg.saveOnEnd), 'saved'), 200);
});
