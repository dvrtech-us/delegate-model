'use strict';

/**
 * ACP v1 client: one agent process, one session, one task. A second prompt is sent only to go on after a refusal.
 * It reports what the agent said and did. Policy (sandbox, permissions, evidence) lives in the callers.
 */

const { spawn } = require('child_process');
const lib = require('../lib');

const HANDSHAKE_MS = 45000; // adapters are often Node programs with a slow cold start
const CANCEL_GRACE_MS = 3000;
const CLOSE_GRACE_MS = 500;
const EXIT_GRACE_MS = 1500;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout fires at once above this
const MAX_LINE = 32 * 1024 * 1024;
const MAX_STDERR = 1024 * 1024;

const MAX_CONTINUES = 5;
const AFTER_REFUSAL =
  'Your last request was refused by the rules of this run, and asking again in another form will be refused too. ' +
  'Continue the task without it, using what you already know. Then give your complete final answer, and say what you could not do.';

const RPC_AUTH_REQUIRED = -32000;
const RPC_NOT_FOUND = -32002;
const RPC_INVALID_PARAMS = -32602;

class ClientError extends Error {
  constructor(cls, message) {
    super(message);
    this.class = cls;
  }
}

/** Newline-delimited JSON-RPC over a child's stdio. */
class Rpc {
  constructor(child, rawLog) {
    this.child = child;
    this.rawLog = rawLog;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderr = '';
    this.dead = null;
    this.onNotification = () => {};
    this.onRequest = () => {};

    // setEncoding keeps multi-byte characters whole across chunks.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (s) => this.feed(s));
    child.stderr.on('data', (s) => {
      this.stderr = (this.stderr + s).slice(-MAX_STDERR);
      lib.appendRaw(rawLog, 'stderr', s);
    });
    child.stdin.on('error', () => {}); // EPIPE once the agent has gone
    child.on('error', (err) => this.fail(new ClientError('backend_failed', `cannot start agent: ${err.message}`)));
    const ended = (code, signal) => {
      if (this.buf.trim()) this.take(this.buf);
      this.buf = '';
      this.fail(new ClientError('backend_failed', `agent exited (${code == null ? signal : code}) before the run completed`));
    };
    child.on('close', ended);
    // 'close' waits for every holder of the pipe, and a background child may hold it long after the agent died.
    child.on('exit', (code, signal) => setTimeout(ended, CLOSE_GRACE_MS, code, signal).unref());
  }

  fail(err) {
    if (this.dead) return;
    this.dead = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  feed(s) {
    this.buf += s;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      this.take(line);
    }
    if (this.buf.length > MAX_LINE) {
      this.buf = '';
      this.fail(new ClientError('protocol_error', 'agent sent a line that is too long'));
    }
  }

  /** A message with unexpected types must end the run with a report, not crash the wrapper. */
  take(raw) {
    try {
      this.line(raw);
    } catch (err) {
      this.fail(new ClientError('protocol_error', `agent sent a malformed message: ${err.message}`));
    }
  }

  line(raw) {
    const t = raw.trim();
    if (!t) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      lib.appendRaw(this.rawLog, 'stdout-nonjson', t + '\n');
      return;
    }
    lib.appendRaw(this.rawLog, 'stdout', t + '\n');
    if (!msg || typeof msg !== 'object') return;
    if (msg.method) {
      if (msg.id === undefined) this.onNotification(msg);
      else this.onRequest(msg);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    // The entry goes last: if reading the reply throws, fail() still has to reject it.
    if (msg.error) {
      const data = msg.error.data == null ? '' : typeof msg.error.data === 'string' ? msg.error.data : JSON.stringify(msg.error.data);
      const err = new Error(String(msg.error.message || 'agent error') + (data ? `: ${data.slice(0, 500)}` : ''));
      err.code = msg.error.code;
      err.reason = msg.error.data && msg.error.data.code; // Grok's own code; the message may be cut
      p.reject(err);
    } else {
      const result = msg.result || {};
      // In wire order: later lines of the same chunk are handled before an awaiting caller resumes.
      if (p.onResult) p.onResult(result);
      p.resolve(result);
    }
    this.pending.delete(msg.id);
  }

  send(obj) {
    if (this.dead) throw this.dead;
    const line = JSON.stringify(Object.assign({ jsonrpc: '2.0' }, obj)) + '\n';
    lib.appendRaw(this.rawLog, 'stdin', line);
    this.child.stdin.write(line);
  }

  request(method, params, timeoutMs, onResult) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const settle = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), onResult });
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new ClientError('protocol_error', `agent did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      try {
        this.send({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  trySend(obj) {
    try {
      this.send(obj);
    } catch {
      /* the agent has gone; the pending request reports it */
    }
  }
}

function flatOptions(opt) {
  const out = [];
  for (const o of (opt && Array.isArray(opt.options) && opt.options) || []) {
    if (o && Array.isArray(o.options)) out.push(...o.options); // grouped
    else if (o) out.push(o);
  }
  return out;
}

/** What the agent last reported about its session. The newest report wins, whichever field carried it. */
/** Adds the numbers of one prompt to the total of the run. */
function addUsage(total, usage) {
  for (const [k, v] of Object.entries(usage)) total[k] = typeof v === 'number' && typeof total[k] === 'number' ? total[k] + v : v;
  return total;
}

const isId = (v) => typeof v === 'string' && v !== '';

class SessionState {
  constructor() {
    this.hasModes = false;
    this.modeId = null;
    this.modeReports = 0;
    this.models = null;
    this.configOptions = [];
  }

  absorb(res) {
    if (!res || typeof res !== 'object') return;
    if (res.modes) {
      this.hasModes = true;
      this.reportMode(res.modes.currentModeId);
    }
    if (res.models) this.models = res.models;
    if (Array.isArray(res.configOptions)) {
      this.configOptions = res.configOptions;
      const mode = this.option('mode');
      if (mode) this.reportMode(mode.currentValue);
    }
  }

  reportMode(id) {
    this.modeId = isId(id) ? id : null;
    this.modeReports++;
  }

  option(category) {
    return (
      this.configOptions.find((o) => o && o.category === category) ||
      this.configOptions.find((o) => o && !o.category && o.id === category) ||
      null
    );
  }

  get modelId() {
    const o = this.option('model');
    if (o && isId(o.currentValue)) return o.currentValue;
    return this.models && isId(this.models.currentModelId) ? this.models.currentModelId : null;
  }
}

async function setOption(rpc, state, sessionId, opt, value, ms) {
  await rpc.request('session/set_config_option', { sessionId, configId: opt.id, value }, ms, (r) => state.absorb(r));
}

async function applyMode(rpc, state, sessionId, want, ms) {
  if (state.modeId === want) return;
  let why = '';
  try {
    if (state.hasModes) {
      const reports = state.modeReports;
      // The reply carries no state, so acceptance counts as the report unless the agent sent one itself.
      await rpc.request('session/set_mode', { sessionId, modeId: want }, ms, () => {
        if (state.modeReports === reports) state.reportMode(want);
      });
    } else if (state.option('mode')) {
      await setOption(rpc, state, sessionId, state.option('mode'), want, ms);
    } else {
      why = 'the agent reports no session modes';
    }
  } catch (err) {
    if (rpc.dead) throw err;
    why = err.message;
  }
  if (state.modeId !== want) {
    throw new ClientError('sandbox_unavailable', `agent session mode is ${state.modeId || 'unknown'}, not ${want}${why ? ` (${why})` : ''}`);
  }
}

async function applyModel(rpc, state, sessionId, want, ms, warnings) {
  if (state.modelId === want) return;
  const opt = state.option('model');
  const listed = opt ? flatOptions(opt).map((o) => o.value) : ((state.models && state.models.availableModels) || []).map((m) => m.modelId);
  if (!opt && !state.models) {
    throw new ClientError('model_unavailable', 'the agent offers no way to choose a model over ACP');
  }
  try {
    if (opt) {
      await setOption(rpc, state, sessionId, opt, want, ms);
    } else {
      await rpc.request('session/set_model', { sessionId, modelId: want }, ms);
      state.models = Object.assign({}, state.models, { currentModelId: want });
    }
  } catch (err) {
    if (rpc.dead) throw err;
    const some = listed.filter(Boolean).slice(0, 20).join(', ');
    throw new ClientError('model_unavailable', `agent refused model ${want}: ${err.message}${some ? `. Offered: ${some}` : ''}`);
  }
  if (state.modelId !== want) warnings.push(`asked for model ${want}; the agent reports ${state.modelId || 'nothing'}`);
}

function classify(err, stderr) {
  if (err instanceof ClientError && err.class !== 'backend_failed') return { class: err.class, message: err.message };
  // Reading a reply of the wrong shape.
  if (err instanceof TypeError) return { class: 'protocol_error', message: `agent sent a malformed reply: ${err.message}` };
  const message = String((err && err.message) || err);
  // stderr is only evidence when the process itself died; otherwise it is just log noise.
  const surface = err instanceof ClientError ? `${message}\n${lib.tailLines(stderr, 20)}` : message;
  if (lib.QUOTA_RE.test(surface)) return { class: 'quota_exceeded', message };
  if ((err && err.code === RPC_AUTH_REQUIRED && /auth/i.test(message)) || lib.AUTH_RE.test(surface)) {
    return { class: 'auth_required', message };
  }
  return { class: 'backend_failed', message };
}

/**
 * Stop the agent and what it left behind. Closing stdin first lets it save its session: under bwrap a signal ends
 * the whole process tree at once. Returns how many processes had moved out of its group.
 */
async function stop(child, runId, graceMs) {
  if (child.pid == null) return 0;
  const exited = () => child.exitCode != null || child.signalCode != null;
  if (!exited()) {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, graceMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (!exited()) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, lib.KILL_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      lib.killProcessTree(child);
    });
  }
  lib.forceKillProcessTree(child);
  if (!exited()) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return lib.killStrays(runId);
}

async function runSession(o) {
  const out = {
    ok: false,
    text: '',
    sessionId: null,
    model: null,
    modeId: null,
    usage: null,
    costUsd: null,
    stopReason: null,
    timedOut: false,
    exitCode: null,
    stderr: '',
    agentInfo: null,
    sessionRetried: false,
    error: null,
    permissions: [],
    warnings: [],
    promptSent: false,
    usedTools: false,
  };
  const runId = lib.randHex(16);
  const outer = process.env.DELEGATE_RUN_ID;
  const mark = outer && /^[0-9a-f:]+$/.test(outer) ? `${outer}:${runId}` : runId;
  const launch = lib.spawnFileArgs(o.file, o.argv);
  let child;
  try {
    child = spawn(
      launch.file,
      launch.argv,
      Object.assign(
        { cwd: o.cwd, env: Object.assign({}, o.env, { DELEGATE_RUN_ID: mark }), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true },
        launch.spawnOpts
      )
    );
  } catch (err) {
    out.exitCode = 1;
    out.error = { class: 'backend_failed', message: `cannot start agent: ${err.message}` };
    return out;
  }
  lib.setActiveChild(child, runId);

  const rpc = new Rpc(child, o.rawLog);
  const state = new SessionState();
  const handshakeMs = Math.min(HANDSHAKE_MS, o.timeoutMs);
  const text = [];
  let messageId = null;
  let toolSince = false;
  let collecting = false;
  let cancelled = false;
  let graceTimer = null;

  const cancel = (err) => {
    if (cancelled) return;
    cancelled = true;
    if (out.sessionId) rpc.trySend({ method: 'session/cancel', params: { sessionId: out.sessionId } });
    // Give the agent a moment to stop cleanly, then end the wait ourselves.
    graceTimer = setTimeout(() => rpc.fail(err), out.sessionId ? CANCEL_GRACE_MS : 0);
  };
  let abort = null;
  const timer = setTimeout(() => {
    out.timedOut = true;
    cancel(new ClientError('timeout', 'agent exceeded --timeout'));
  }, Math.min(o.timeoutMs, MAX_TIMER_MS));

  rpc.onNotification = (msg) => {
    if (msg.method !== 'session/update') return;
    const p = msg.params || {};
    const u = p.update;
    if (!u || typeof u !== 'object') return;
    if (collecting && /^tool_call/.test(u.sessionUpdate)) out.usedTools = true;
    // Subagent sessions share the pipe; their text is not this session's answer.
    if (out.sessionId && p.sessionId && p.sessionId !== out.sessionId) return;
    if (u.sessionUpdate === 'config_option_update') state.absorb(u);
    if (u.sessionUpdate === 'current_mode_update' && u.currentModeId) {
      state.reportMode(u.currentModeId);
    }
    if (!collecting) return; // session/load replays history
    if (o.expectMode && state.modeId !== o.expectMode && !abort) {
      abort = new ClientError('sandbox_unavailable', `agent left session mode ${o.expectMode} for ${state.modeId} during the run`);
      cancel(abort);
    }
    if (u.sessionUpdate === 'tool_call') toolSince = true;
    if (u.sessionUpdate === 'agent_message_chunk') {
      const c = u.content;
      const piece = typeof c === 'string' ? c : c && c.type === 'text' && c.text != null ? String(c.text) : '';
      if (piece) {
        // A remark before a tool call and the answer after it are separate messages. Not every agent sends ids.
        const next = u.messageId && messageId ? u.messageId !== messageId : toolSince;
        if (next && text.length) text.push('\n\n');
        text.push(piece);
        messageId = u.messageId || null;
        toolSince = false;
      }
    }
    if (u.sessionUpdate === 'usage_update') {
      out.usage = Object.assign({}, out.usage, { used: u.used, size: u.size });
      if (u.cost && u.cost.currency === 'USD' && typeof u.cost.amount === 'number') out.costUsd = u.cost.amount;
    }
  };

  rpc.onRequest = (msg) => {
    if (msg.method !== 'session/request_permission') {
      rpc.trySend({ id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
      return;
    }
    let d = null;
    if (!cancelled && collecting) {
      try {
        d = o.decidePermission(msg.params || {});
      } catch (err) {
        d = { response: null, decision: 'cancel', reason: `permission check failed: ${err.message}` };
      }
    }
    if (d && d.decision === 'allow') out.usedTools = true;
    if (d) out.permissions.push({ tool: d.tool || null, kind: d.kind || null, decision: d.decision, reason: d.reason });
    rpc.trySend({ id: msg.id, result: (d && d.response) || { outcome: { outcome: 'cancelled' } } });
  };

  try {
    const init = await rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'delegate-model', title: 'Delegate Model', version: lib.PLUGIN_VERSION },
      },
      handshakeMs
    );
    if (init.protocolVersion !== 1) {
      throw new ClientError('protocol_error', `agent speaks ACP version ${init.protocolVersion}, not 1`);
    }
    const info = init.agentInfo;
    const metaVersion = init._meta && init._meta.agentVersion;
    if (info) out.agentInfo = { name: info.name || null, version: info.version || null };
    else if (metaVersion) out.agentInfo = { name: null, version: String(metaVersion) };

    const params = { cwd: o.cwd, mcpServers: [] };
    if (o.session) {
      if (init.agentCapabilities && init.agentCapabilities.loadSession) {
        try {
          await rpc.request('session/load', Object.assign({ sessionId: o.session }, params), handshakeMs, (r) => state.absorb(r));
          out.sessionId = o.session;
        } catch (err) {
          if (err.reason === 'sandbox_mismatch') {
            throw new ClientError('usage', `session ${o.session} was started with a different --mode or --sandbox, and this agent cannot change that`);
          }
          const unknown = [RPC_INVALID_PARAMS, RPC_NOT_FOUND].includes(err.code) || err.reason === 'FS_NOT_FOUND' || lib.UNKNOWN_SESSION_RE.test(err.message);
          if (rpc.dead || !unknown) throw err;
          out.warnings.push(`session ${o.session} was not found; started a new one`);
        }
      } else {
        out.warnings.push('the agent cannot resume sessions; started a new one');
      }
      out.sessionRetried = !out.sessionId;
    }
    if (!out.sessionId) {
      const created = await rpc.request('session/new', params, handshakeMs, (r) => state.absorb(r));
      if (!isId(created.sessionId)) throw new ClientError('protocol_error', 'session/new returned no sessionId');
      out.sessionId = created.sessionId;
    }

    if (o.model) await applyModel(rpc, state, out.sessionId, o.model, handshakeMs, out.warnings);
    // Mode last: switching model may reset it.
    if (o.expectMode) await applyMode(rpc, state, out.sessionId, o.expectMode, handshakeMs);

    if (!o.probeOnly) {
      if (out.timedOut) throw new ClientError('timeout', 'agent exceeded --timeout');
      if (o.expectMode && state.modeId !== o.expectMode) {
        throw new ClientError('sandbox_unavailable', `agent session mode is ${state.modeId || 'unknown'}, not ${o.expectMode}`);
      }
      collecting = true;
      out.promptSent = true;
      const prompt = async (words) => {
        const res = await rpc.request('session/prompt', { sessionId: out.sessionId, prompt: [{ type: 'text', text: words }] });
        out.stopReason = res.stopReason || null;
        const usage = res.usage || (res._meta && res._meta.usage); // Grok reports it under _meta
        if (usage && typeof usage === 'object') out.usage = Object.assign({}, out.usage, addUsage(spent, usage));
      };
      const spent = {};
      const refusals = () => out.permissions.filter((d) => d.decision === 'reject').length;
      let before = 0;
      await prompt(o.brief || '');
      // Some agents drop the whole turn at a refusal. The next requests are judged like the first.
      for (let n = 0; n < MAX_CONTINUES && o.refusalEndsTurn && out.stopReason === 'cancelled' && !cancelled && refusals() > before; n++) {
        before = refusals();
        await prompt(AFTER_REFUSAL);
      }
      collecting = false;
      if (abort) throw abort;
      if (out.timedOut) throw new ClientError('timeout', 'agent exceeded --timeout');
      if (out.stopReason !== 'end_turn') {
        out.error = { class: 'backend_failed', message: `agent stopped early: ${out.stopReason || 'no stop reason'}` };
      }
    }
  } catch (err) {
    if (out.timedOut) out.error = { class: 'timeout', message: 'agent exceeded --timeout' };
    else if (abort) out.error = { class: abort.class, message: abort.message };
    else out.error = classify(err, rpc.stderr);
  }

  clearTimeout(timer);
  clearTimeout(graceTimer);
  const crashed = child.exitCode;
  const left = await stop(child, runId, out.timedOut ? 0 : EXIT_GRACE_MS);
  if (left) out.warnings.push(`stopped ${left} background process(es) the agent left running`);
  if (lib.getActiveChild() === child) lib.setActiveChild(null);
  out.text = text.join('');
  out.model = state.modelId;
  out.modeId = state.modeId;
  out.stderr = rpc.stderr;
  out.ok = !out.error;
  // We stop the agent ourselves, so its exit code only means something if it died first.
  out.exitCode = out.ok ? 0 : crashed || 1;
  return out;
}

module.exports = { runSession };
