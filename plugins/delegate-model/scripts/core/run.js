'use strict';

/** One delegated run: plan it, start the agent, check the evidence, report. */

const fs = require('fs');
const path = require('path');
const lib = require('../lib');
const presets = require('./presets');
const { runSession } = require('./client');
const { resolveSandbox, wrapCommand } = require('./sandbox');
const { buildChildEnv } = require('./env');
const { decide } = require('./permissions');
const git = require('./git');
const tripwire = require('./tripwire');
const runs = require('./runs');

const READ_PREFIX =
  '[READ-ONLY] Do not edit, write, create, or delete files. Do not run commands that change state. Answer from inspection only.\n\n';
const START_TRIES = 4;
const EXIT_2 = new Set(['usage', 'not_installed', 'sandbox_unavailable']);

const HINTS = {
  timeout: 'raise --timeout or narrow the brief; see rawLog',
  quota_exceeded: 'add credits or wait for the quota to reset',
  model_unavailable: 'pass a model the agent offers, or leave out --model',
  sandbox_unavailable: 'the task was not sent. Run `delegate.js doctor <agent>`; --sandbox external|off only if you accept the risk',
  protocol_error: 'the command may not be an ACP agent, or its version is too old; see rawLog',
  permission_denied: 'the agent asked for something this mode does not allow; see permissions',
  empty_final_message: 'check changes before retrying: work may have happened',
};

function realDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Some agents only ask when they want to leave their own sandbox. Saying yes would make the approval the boundary,
 * so under that sandbox only file edits inside the folder, in write mode, can be approved.
 */
function decideFor({ preset, mode, cwd, kind }) {
  const sandboxed = kind !== 'off';
  return (params) => {
    const asked = params && params.toolCall && params.toolCall.kind;
    const d = decide({ mode, cwd, sandboxed, params });
    if (kind !== 'native' || !preset.approvalsEscalate || (mode === 'write' && asked === 'edit')) return d;
    const options = (params && params.options) || [];
    const no = options.find((o) => o && o.kind === 'reject_once') || options.find((o) => o && o.kind === 'reject_always');
    const outcome = no ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' };
    return Object.assign(d, { response: { outcome }, decision: 'reject', reason: 'the agent asked to go outside its own sandbox' });
  };
}

/** Everything that can be decided before the agent starts. Emits and exits on refusal. */
function plan(opts, env) {
  const { preset, mode } = opts;
  const refuse = (error) => lib.emit(lib.baseEnvelope({ backend: opts.backend, mode, cwd: opts.cwd, error, exitCode: 2 }), 2);

  lib.refuseIfNested({ backend: opts.backend, mode, cwd: opts.cwd });
  if (!fs.existsSync(opts.cwd) || !fs.statSync(opts.cwd).isDirectory()) {
    refuse({ class: 'usage', message: '--cwd is not a directory', hint: 'pass an existing absolute folder' });
  }
  const badRunDir = runs.runDirProblem(opts.runDir, opts.cwd);
  if (badRunDir) refuse({ class: 'usage', message: badRunDir, hint: 'an earlier run may have put the link there; look at it, then remove it or choose another folder' });
  const bin = lib.findBinary(preset.bin);
  if (!bin) refuse({ class: 'not_installed', message: `agent program not found: ${preset.bin}`, hint: preset.installHint });

  // Settle the sandbox before creating a worktree, so a refusal leaves nothing behind.
  const sandbox = resolveSandbox({ requested: opts.sandbox, preset, mode, cwd: realDir(opts.cwd), platform: process.platform, env });
  if (!sandbox.ok) refuse(Object.assign({ hint: HINTS.sandbox_unavailable }, sandbox.error));

  const { effectiveCwd, worktreeInfo } = lib.prepareCwd(opts, { backend: opts.backend, mode });
  const cwd = realDir(effectiveCwd);
  const child = buildChildEnv({ preset, mode, sandbox: sandbox.kind, base: env, passEnv: opts.passEnv });
  const args = preset.args({ mode, sandbox: sandbox.kind }).concat(opts.extraArgs);
  const { statePaths, protectedPaths, readPaths, hiddenPaths, watchedJson } = preset;
  if (sandbox.kind === 'bwrap' && !opts.dryRun) {
    for (const p of statePaths) if (!fs.existsSync(p) && !path.extname(p.replace(/\/\./g, '/'))) lib.mkdir0700(p);
  }
  const gitDirs = opts.worktreeRequested && opts.dryRun ? git.gitDirs(opts.cwd) : git.gitDirs(cwd);
  const wrapped = wrapCommand({ plan: sandbox, bin, args, cwd, mode, statePaths, protectedPaths, readPaths, hiddenPaths, gitDirs, dryRun: opts.dryRun });
  return {
    cwd,
    shownCwd: effectiveCwd,
    worktreeInfo,
    sandbox,
    env: child.env,
    removed: child.removed,
    file: wrapped.file,
    argv: wrapped.argv,
    command: [wrapped.file].concat(wrapped.argv),
    warnings: (sandbox.warnings || []).slice(),
    checkTripwire: opts.dryRun ? null : tripwire.arm({
      // readPaths are only read-only under bwrap; elsewhere the agent may well create them itself.
      protectedPaths: protectedPaths.concat(sandbox.kind === 'bwrap' ? readPaths || [] : []),
      watchedJson,
      gitDirs,
    }),
  };
}

function sandboxReport(s) {
  return { kind: s.kind, profile: s.profile || null, noNewPrivs: !!s.noNewPrivs };
}

/** A native sandbox that cannot start makes the agent exit; say so instead of "backend failed". */
function refineError(error, result, p, opts) {
  if (!error) return null;
  let cls = error.class;
  if (cls === 'backend_failed' && !result.sessionId && p.sandbox.kind !== 'off' && /^(error|bwrap|setpriv|warning)\b.*(sandbox|namespace|bwrap|privs)/im.test(result.stderr)) {
    cls = 'sandbox_unavailable';
  }
  if (cls === 'usage') return { class: cls, message: error.message, hint: 'leave out --session to start a new session, and repeat the context it needs' };
  const hint = cls === 'auth_required' ? opts.preset.authHint({ headless: !process.stdout.isTTY }) : HINTS[cls] || 'see stderrTail and rawLog';
  const detail = cls === 'sandbox_unavailable' && error.class !== cls ? `: ${lib.tailLines(result.stderr, 2)}` : '';
  if (cls === 'sandbox_unavailable' && result.promptSent) {
    return { class: cls, message: error.message, hint: 'the run was stopped part way; check changes before you retry' };
  }
  return { class: cls, message: error.message + detail, hint };
}

function describe(changes) {
  const parts = [];
  if (changes.files.length) parts.push(`files: ${changes.files.slice(0, 5).map((f) => f.path).join(', ')}`);
  if (changes.commits.length) parts.push(`${changes.commits.length} commit(s)`);
  if (changes.refsChanged) parts.push('refs');
  if (changes.configChanged) parts.push('git config, hooks or ignore rules');
  return parts.join('; ') || 'repository state';
}

async function run(opts, env) {
  const p = plan(opts, env);
  const timeoutSecs = lib.resolveTimeoutSecs(opts.timeout);

  if (opts.dryRun) {
    const report = {
      command: p.command,
      cwd: p.shownCwd,
      timeoutSecs,
      mode: opts.mode,
      backend: opts.backend,
      model: opts.model,
      worktree: p.worktreeInfo,
      sandbox: sandboxReport(p.sandbox),
      expectMode: opts.preset.expectMode({ mode: opts.mode, sandbox: p.sandbox.kind }),
      removedEnv: p.removed,
      warnings: p.warnings,
    };
    if (opts.agentRaw) report.agent = opts.agentRaw;
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 0;
    return;
  }

  const probeOnly = opts.command === 'doctor';
  const record = runs.createRun({ name: opts.backend, runDir: opts.runDir, env });
  runs.saveStart(record, { argv: p.command, brief: opts.brief });
  const look = () => git.snapshot(p.cwd, { ignore: [record.rawLog] });
  const before = look();
  const started = Date.now();
  const deadline = started + timeoutSecs * 1000;

  const attempt = (session) =>
    runSession({
      file: p.file,
      argv: p.argv,
      env: p.env,
      cwd: p.cwd,
      brief: (opts.mode === 'read' ? READ_PREFIX : '') + opts.brief,
      session,
      model: opts.model,
      expectMode: opts.preset.expectMode({ mode: opts.mode, sandbox: p.sandbox.kind }),
      decidePermission: decideFor({ preset: opts.preset, mode: opts.mode, cwd: p.cwd, kind: p.sandbox.kind }),
      timeoutMs: Math.max(1, deadline - Date.now()),
      refusalEndsTurn: opts.preset.refusalEndsTurn,
      rawLog: record.rawFd,
      probeOnly,
    });
  /** One session and prompt. Starts again only when the agent refused to start, before any prompt. */
  const once = async (session) => {
    for (let n = 1; ; n++) {
      const r = await attempt(session);
      const { startClash } = opts.preset;
      const clash = startClash && !r.sessionId && !r.promptSent && r.error && r.error.class === 'backend_failed' && startClash.test(`${r.error.message}\n${r.stderr}`);
      const pause = 1000 * n + Math.random() * 1500; // apart from the others that clashed
      if (!clash || n === START_TRIES || Date.now() + pause > deadline) {
        if (n > 1) r.warnings.push(`the agent refused to start ${clash ? n : n - 1} time(s), probably because another copy was starting; tried again`);
        return r;
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  };
  const evidence = () => (before ? git.compare(before, look()) : null);

  let result = await once(opts.session);
  let changes = evidence();
  let emptyRetried = false;
  let permissions = result.permissions;
  const warnings = p.warnings.concat(result.warnings);
  if (!probeOnly && result.ok && lib.isEmptyText(result.text) && !result.usedTools && changes && !changes.changed && Date.now() < deadline) {
    emptyRetried = true;
    const sessionRetried = result.sessionRetried;
    // The same session, so a follow-up keeps its context.
    result = await once(sessionRetried ? null : opts.session);
    result.sessionRetried = result.sessionRetried || sessionRetried;
    result.promptSent = true; // by the first attempt, even if this one never got that far
    permissions = permissions.concat(result.permissions);
    warnings.push(...result.warnings);
    changes = evidence();
  }
  warnings.push(...p.checkTripwire());
  if (changes && changes.configChanged) warnings.push('git config, hooks or ignore rules changed during this run; inspect them before you use git here');
  const lostEvidence = !!before && !changes;
  if (lostEvidence) warnings.push('the Git folder could be read before this run but not after it; what changed is unknown');
  if (changes && changes.partial) warnings.push(`the evidence in changes is partial: ${changes.partial}`);
  if (!before && !probeOnly) {
    const why = git.gitDirs(p.cwd).length ? 'the Git folder could not be read' : 'not a Git folder';
    warnings.push(`${why}: no evidence of what changed is available`);
  }

  let error = result.error;
  const rejected = permissions.some((d) => d.decision !== 'allow');
  if (error && error.class === 'backend_failed' && rejected && ['refusal', 'cancelled'].includes(result.stopReason)) {
    error = { class: 'permission_denied', message: `agent stopped (${result.stopReason}) after a permission was refused` };
  }
  if (!error && !probeOnly && lib.isEmptyText(result.text)) {
    error = { class: 'empty_final_message', message: 'agent finished but its final text was empty' };
  }
  error = refineError(error, result, p, opts);
  // Wins over every other error: the caller must know a read run was not read-only.
  if (opts.mode === 'read' && (lostEvidence || (changes && changes.changed))) {
    error = {
      class: 'read_mode_violated',
      message: `the repository changed during a read run (${changes ? describe(changes) : 'it can no longer be read'})`,
      hint: 'see changes. Another program working in the same folder at the same time also causes this',
    };
  }

  const ok = !error;
  // Exit 2 tells the caller that nothing was attempted.
  const code = ok ? 0 : EXIT_2.has(error.class) && !result.promptSent ? 2 : 1;
  const clipped = lib.clipText(result.text);
  const envelope = lib.baseEnvelope({
    ok,
    backend: opts.backend,
    mode: opts.mode,
    model: result.model,
    cwd: p.shownCwd,
    worktree: p.worktreeInfo,
    command: p.command,
    exitCode: ok ? 0 : code === 2 ? 2 : result.exitCode || code,
    timedOut: result.timedOut,
    durationMs: Date.now() - started,
    text: clipped.text,
    textTruncated: clipped.truncated,
    textFile: record.textFile,
    sessionId: result.sessionId,
    usage: result.usage,
    costUsd: result.costUsd,
    emptyRetried,
    sessionRetried: result.sessionRetried,
    gitStatus: git.statusText(p.cwd),
    stderrTail: lib.tailLines(result.stderr, 40),
    rawLog: record.rawLog,
    error,
    sandbox: sandboxReport(p.sandbox),
    permissions,
    changes,
    warnings,
    agentInfo: result.agentInfo,
  });
  if (probeOnly) envelope.doctor = { sessionMode: result.modeId, removedEnv: p.removed, tested: !!opts.preset.tested };
  try {
    runs.saveEnd(record, { envelope, text: result.text });
  } catch (err) {
    envelope.textFile = null;
    if (!runs.isIntact(record) || !fs.existsSync(record.rawLog)) envelope.rawLog = null;
    warnings.push(`the run record could not be saved (${err.code || err.message})${clipped.truncated ? '; the full text is lost' : ''}`);
  }
  runs.prune(record, env);
  lib.emit(envelope, code);
}

function listAgents(json) {
  const rows = presets.listPresets().map((a) => ({
    name: a.name,
    title: a.title,
    program: a.bin,
    installed: !!lib.findBinary(a.bin),
    tested: !!a.tested,
    sandbox: a.native ? 'native' : 'bwrap',
    install: a.installHint,
  }));
  if (json) {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return;
  }
  const w = Math.max(...rows.map((r) => r.name.length)) + 2;
  for (const r of rows) {
    process.stdout.write(
      `${r.name.padEnd(w)}${(r.installed ? 'installed' : 'not installed').padEnd(15)}${(r.tested ? 'tested' : 'untested').padEnd(10)}${r.sandbox}\n`
    );
  }
}

async function main(argv, env) {
  const opts = require('./cli').parse(argv, env);
  if (opts.command === 'agents') listAgents(opts.json);
  else await run(opts, env);
}

function start(argv) {
  main(argv, process.env).catch((err) => {
    lib.killActiveChildGroup();
    lib.emit(
      lib.baseEnvelope({ error: { class: 'backend_failed', message: String((err && err.stack) || err), hint: 'delegate-model crashed' }, exitCode: 1 }),
      1
    );
  });
}

module.exports = { start };
