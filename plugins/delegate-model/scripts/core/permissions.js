'use strict';

/**
 * Answers ACP v1 session/request_permission. Zero npm dependencies.
 *
 * This is the SECOND layer. The sandbox is the boundary. Command checking is
 * BEST EFFORT: it reads the command text only. It cannot see what a script file,
 * an interpreter one-liner (python -c, node -e), a Makefile, a package script,
 * a repository or user git alias, or a shell function from a profile will do,
 * and it does not track every way a shell can build a word. Loop bodies are read
 * once, so a value set late in a body is not seen at its start, and the effect
 * of a function call on variables is not followed. A "cd" that may not have run
 * counts as run when its folder exists. Paths are checked at decision time, so a
 * later symlink swap is not seen.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TITLE_LIMIT = 120;
const REDACT_LIMIT = 1000;
const MAX_LINKS = 40;
const MAX_DEPTH = 8;
const MAX_COMMAND = 200000;
const MAX_NESTING = 50;
const MAX_GLOB_ENTRIES = 20000;
const MAX_BRACE_WORD = 4096;
const MAX_WORK = 5e6; // about half a second

class Deny extends Error {}
const deny = (reason) => {
  throw new Deny(reason);
};

// Work done by the current decide() call, which is synchronous. One unit is roughly 0.1 microseconds.
let work = 0;
function spend(units) {
  work += units;
  if (work > MAX_WORK) deny('command too complex to check');
}

// ---------------------------------------------------------------- paths

/** Physical resolution, one component at a time, as the kernel does it. Missing tails are kept. */
function resolveReal(input) {
  if (input.includes('\0')) deny('path contains a NUL byte');
  const root = path.parse(input).root || path.sep;
  let cur = root;
  const queue = input.slice(root.length).split('/').reverse(); // next component last
  let links = 0;
  let missing = false;
  while (queue.length) {
    const part = queue.pop();
    spend(10);
    if (part === '' || part === '.') continue;
    if (part === '..') {
      spend(cur.length);
      cur = path.dirname(cur);
      missing = false;
      continue;
    }
    spend(50 + cur.length);
    const next = path.join(cur, part);
    if (!missing) {
      let st = null;
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') deny('path cannot be examined');
        missing = true;
      }
      if (st && st.isSymbolicLink()) {
        if (++links > MAX_LINKS) deny('symlink loop');
        const target = fs.readlinkSync(next);
        if (path.isAbsolute(target)) cur = path.parse(target).root;
        queue.push(...target.split('/').reverse());
        continue;
      }
    }
    cur = next;
  }
  return cur;
}

function homeDirs() {
  const out = new Set([os.homedir()]);
  if (process.env.HOME) out.add(process.env.HOME);
  return [...out].filter(Boolean);
}

function joinRaw(base, p) {
  // No lexical normalisation here: "link/.." must be resolved physically.
  return path.isAbsolute(p) ? p : `${base.replace(/\/+$/, '')}/${p}`;
}

/** Every reading of a path a tool might use: physical, and ".." collapsed first. */
function pathViews(base, raw) {
  let p = String(raw);
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      deny('unreadable file URI');
    }
  }
  if (p === '~' || p.startsWith('~/')) p = os.homedir() + p.slice(1);
  const abs = joinRaw(base, p);
  const lexical = path.resolve(abs);
  return [...new Set([resolveReal(abs), resolveReal(lexical)])].map((real) => ({ real, lexical }));
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const CRED_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.azure', '.config/gh', '.config/gcloud', 'run/secrets'];
const CRED_FILES = [
  '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc', '.docker/config.json', '.config/git/credentials',
  '.codex/auth.json', '.grok/auth.json', '.claude/.credentials.json', '.claude.json', '.local/share/opencode/auth.json',
  '.gemini/oauth_creds.json', '.cargo/credentials', '.cargo/credentials.toml', 'etc/shadow', 'etc/gshadow', 'etc/sudoers',
];
const CRED_ENV = [['CODEX_HOME', 'auth.json'], ['GROK_HOME', 'auth.json'], ['CLAUDE_CONFIG_DIR', '.credentials.json']];

/** Absolute credential locations of this user, so that a search of a folder above one can be refused. */
function userCredentials() {
  const relative = [...CRED_DIRS, ...CRED_FILES].filter((rel) => /^[._]/.test(rel));
  const out = homeDirs().flatMap((home) => relative.map((rel) => path.join(home, rel)));
  for (const [envName, file] of CRED_ENV) if (process.env[envName]) out.push(path.resolve(process.env[envName], file));
  for (const p of out.slice()) {
    try {
      out.push(fs.realpathSync(p));
    } catch {
      /* not there */
    }
  }
  return out;
}

function isCredentialPath(p) {
  const s = `${p.replace(/\/+/g, '/').toLowerCase()}/`;
  if (/^\/proc\/.+\/(environ|mem)\/$/.test(s)) return true;
  if (CRED_DIRS.some((d) => s.includes(`/${d}/`))) return true;
  if (CRED_FILES.some((f) => s.endsWith(`/${f}/`))) return true;
  for (const [envName, file] of CRED_ENV) {
    const dir = process.env[envName];
    if (dir && s === `${path.join(dir, file).toLowerCase()}/`) return true;
  }
  return false;
}

/** .git itself, or config / hooks / info anywhere under a .git (nested, modules, worktrees). */
function isGitProtected(p) {
  const parts = p.toLowerCase().split('/');
  const i = parts.indexOf('.git');
  if (i < 0) return false;
  if (i === parts.length - 1) return true;
  return parts.slice(i + 1).some((x) => ['config', 'config.worktree', 'hooks', 'info', 'commondir'].includes(x));
}

const hasGitPart = (rel) => rel.toLowerCase().split('/').includes('.git');

const PATH_KEYS = new Set([
  'path', 'file_path', 'filepath', 'target_file', 'targetfile', 'abs_path', 'abspath', 'absolute_path', 'absolutepath',
  'paths', 'file_paths', 'filepaths', 'files', 'file', 'filename', 'file_name', 'destination', 'destination_path',
  'destinationpath', 'dest', 'new_path', 'newpath', 'old_path', 'oldpath', 'move_path', 'movepath', 'notebook_path',
  'directory', 'dir', 'target_directory', 'source_path', 'sourcepath', 'target_path', 'targetpath',
]);
// These are paths for move-like tools but can be free text elsewhere.
const LOOSE_PATH_KEYS = new Set(['source', 'target', 'from', 'to']);
const URI_KEYS = new Set(['uri', 'file_uri', 'fileuri', 'url']);
const CONTENT_KEYS = new Set(['content', 'contents', 'newtext', 'oldtext', 'new_string', 'old_string', 'text']);

function patchPaths(text, out) {
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;
  let m;
  while ((m = re.exec(text))) out.push(m[1].trim());
}

function collectPaths(toolCall) {
  const out = [];
  const add = (v) => {
    if (typeof v === 'string' && v !== '') out.push(v);
  };
  for (const loc of Array.isArray(toolCall.locations) ? toolCall.locations : []) add(loc && loc.path);
  for (const c of Array.isArray(toolCall.content) ? toolCall.content : []) {
    if (c && c.type === 'diff') add(c.path);
  }
  const walk = (node, depth, inPathList) => {
    if (depth > 5 || node == null) return;
    if (typeof node === 'string') {
      if (inPathList) add(node);
      else if (node.startsWith('*** ')) patchPaths(node, out);
      return;
    }
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1, inPathList);
      return;
    }
    if (typeof node !== 'object') return;
    for (const [key, v] of Object.entries(node)) {
      const k = key.toLowerCase();
      if (CONTENT_KEYS.has(k)) continue;
      if (k === 'changes' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const file of Object.keys(v)) add(file);
      }
      if (URI_KEYS.has(k) && typeof v === 'string') {
        if (/^file:\/\//i.test(v) || (k !== 'url' && !v.includes('://'))) add(v);
      } else if (PATH_KEYS.has(k)) walk(v, depth + 1, true);
      else if (LOOSE_PATH_KEYS.has(k) && typeof v === 'string') {
        if (!v.includes('\n')) add(v);
      } else walk(v, depth + 1, false);
    }
  };
  walk(toolCall.rawInput, 0, false);
  const raw = toolCall.rawInput;
  if (typeof raw === 'string') patchPaths(raw, out);
  if (toolCall.kind === 'read') {
    if (typeof raw === 'string' && !raw.includes('\n')) add(raw);
    // Nothing structured: the title may still name the file. This can only add a reason to refuse.
    if (!out.length) out.push(...(String(toolCall.title || '').slice(0, 1000).match(/[^\s'"`]*\/[^\s'"`]*/g) || []));
  }
  return [...new Set(out)];
}

/** The fixed leading folder of absolute search patterns. "/" alone is skipped: it is more likely a regex. */
function patternPaths(toolCall) {
  const raw = toolCall.rawInput;
  if (!raw || typeof raw !== 'object') return [];
  return ['pattern', 'glob', 'glob_pattern', 'include']
    .map((k) => raw[k])
    .filter((v) => typeof v === 'string' && /^(\/|~|file:\/\/)/i.test(v))
    .map((v) => {
      const g = v.search(/[*?[{]/);
      return g < 0 ? v : v.slice(0, v.lastIndexOf('/', g) + 1);
    })
    .filter((v) => /[^/]/.test(v));
}

function checkEdit(cwd, cwdReal, paths, kind) {
  if (!paths.length) deny('edit with no discoverable path');
  for (const p of paths) {
    for (const v of pathViews(cwd, p)) {
      if (!isInside(v.real, cwdReal)) deny('edit resolves outside the working directory');
      if (v.real === cwdReal && kind !== 'edit') deny('would remove or move the working directory');
      if (isGitProtected(v.real) || isGitProtected(v.lexical)) deny('git config and hooks are protected');
      if (isCredentialPath(v.real) || isCredentialPath(v.lexical)) deny('credential path');
    }
  }
}

function checkRead(cwd, cwdReal, paths, kind) {
  const secrets = kind === 'search' ? userCredentials() : [];
  for (const p of paths) {
    for (const v of pathViews(cwd, p)) {
      if (isCredentialPath(v.real) || isCredentialPath(v.lexical)) deny('credential path');
      if (kind === 'search' && v.real !== cwdReal && secrets.some((p) => isInside(p, v.real))) {
        deny('search would cover credential files');
      }
    }
  }
}

// ---------------------------------------------------------------- shell tokenizer

/** Heredoc text from the start of its first line. closed is false when the delimiter line is missing. */
function readHeredoc(s, i, delim, stripTabs) {
  const body = [];
  while (i < s.length) {
    spend(2);
    let end = s.indexOf('\n', i);
    if (end < 0) end = s.length;
    const line = s.slice(i, end);
    spend(line.length >> 5);
    i = end + 1;
    if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) return { body: body.join('\n'), next: Math.min(i, s.length), closed: true };
    body.push(line);
  }
  return { body: body.join('\n'), next: s.length, closed: false };
}

const HEREDOC = /<<(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|()<>'"\\`$])+)/y;

/** Index just past the ")" that closes an already-open "(". Knows quotes, comments, heredocs and nested "$(". */
function closingParen(s, i, nesting = 0) {
  if (nesting > MAX_NESTING) deny('command nesting too deep to check');
  const start = i;
  const arithmetic = s[i] === '('; // "$((": "<<" is a shift and "#" a number base
  const heredocs = [];
  let depth = 1;
  let quote = null;
  let escaped = -1;
  let cases = 0; // inside "case ... esac" a lone ")" ends a pattern, not the group
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quote !== "'") {
      escaped = ++i;
      continue;
    }
    if (c === '$' && s[i + 1] === '(' && (!quote || quote === '"')) {
      i = closingParen(s, i + 2, nesting + 1) - 1;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '$' && s[i + 1] === '{') {
      const end = s.indexOf('}', i);
      if (end < 0) break;
      i = end;
      continue;
    }
    const wordStart = escaped !== i - 1 && /[\s;&|(]/.test(s[i - 1]);
    if (wordStart) {
      // Only where a command can start: "grep case file" is not a case statement.
      const before = s.slice(Math.max(start, i - 16), i);
      if (/^case\s/.test(s.slice(i, i + 5)) && /(^|[;&|({\n]|\b(then|do|else))\s*$/.test(before)) cases++;
      else if (cases && /^esac(?![\w-])/.test(s.slice(i, i + 5))) cases--;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '#' && wordStart && !arithmetic) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === '<' && !arithmetic && s.startsWith('<<', i)) {
      HEREDOC.lastIndex = i;
      const m = s[i + 2] === '<' ? null : HEREDOC.exec(s);
      if (m) heredocs.push({ delim: m[2].replace(/\\(.)|['"]/g, '$1'), stripTabs: m[1] === '-' });
      i += m ? m[0].length - 1 : 2;
    } else if (c === '\n') {
      for (const h of heredocs.splice(0)) {
        const doc = readHeredoc(s, i + 1, h.delim, h.stripTabs);
        if (!doc.closed) break;
        i = doc.next - 1;
      }
    } else if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 1 && cases) continue;
      if (--depth === 0) return i + 1;
    }
  }
  return deny('command cannot be parsed');
}

function closingBacktick(s, i) {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') return i + 1;
  }
  return deny('command cannot be parsed');
}

/** "$..." or "`...`" at s[i]. Appends to word; returns next index, or i when it is a plain "$". */
function readExpansion(s, i, word, quoted = false) {
  if (s[i] === '`') {
    const end = closingBacktick(s, i + 1);
    word.subs.push(s.slice(i + 1, end - 1).replace(/\\([`\\$])/g, '$1'));
    word.parts.push({ variable: '`', quoted });
    return end;
  }
  const n = s[i + 1];
  if (n === '(') {
    const end = closingParen(s, i + 2);
    spend(end - i);
    const inner = s.slice(i + 2, end - 1);
    if (inner.startsWith('(') && inner.endsWith(')')) scanSubs(inner, word);
    else word.subs.push(inner);
    word.parts.push({ variable: '(', quoted });
    return end;
  }
  if (n === '[') {
    // Old arithmetic: $[1 << 2]
    const end = s.indexOf(']', i + 2);
    if (end < 0) return i;
    scanSubs(s.slice(i + 2, end), word);
    word.parts.push({ variable: '{', quoted });
    return end + 1;
  }
  if (n === '{') {
    const end = s.indexOf('}', i + 2);
    if (end < 0) deny('command cannot be parsed');
    const inner = s.slice(i + 2, end);
    scanSubs(inner, word);
    const name = /^(\w+)(:?-)?$/.exec(inner); // "${X:-}" is $X, or nothing
    word.parts.push({ variable: name ? name[1] : '{', quoted });
    return end + 1;
  }
  const m = /^(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(s.slice(i + 1));
  if (!m) return i;
  word.parts.push({ variable: m[0], quoted });
  return i + 1 + m[0].length;
}

function scanSubs(text, word) {
  const sink = { parts: [], subs: word.subs };
  for (let i = 0; i < text.length; ) {
    if (text[i] === '`' || (text[i] === '$' && text[i + 1] === '(')) i = readExpansion(text, i, sink);
    else i++;
  }
}

const ANSI = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };

function decodeAnsi(s) {
  return s.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/g, (all, e) => {
    if (e[0] === 'x' || e[0] === 'u') return e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : all;
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return ANSI[e] !== undefined ? ANSI[e] : all;
  });
}

const OPERATORS = ['<<<', '<<-', '&>>', ';;&', '&&', '||', ';;', ';&', '|&', '<<', '>>', '>&', '<&', '&>', '>|', '<>', ';', '&', '|', '(', ')', '<', '>'];

/** Index just past "((...))" at s[i], or -1 when the brackets are two nested subshells. */
function arithmeticEnd(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '(') {
      if (++depth > MAX_NESTING) deny('command nesting too deep to check');
    } else if (s[j] === ')' && --depth === 1) return s[j + 1] === ')' ? j + 2 : -1;
  }
  return -1;
}

/** Tokens: {word} | {op}. Heredoc bodies are attached to their operator token. */
function tokenize(src) {
  const s = String(src);
  if (s.length > MAX_COMMAND) deny('command too long to check');
  const tokens = [];
  const heredocs = [];
  let word = null;
  const cur = () => word || (word = { parts: [], subs: [], quoted: false });
  const lit = (text, quoted) => {
    const w = cur();
    if (quoted) w.quoted = true;
    w.parts.push({ text, quoted });
  };
  const flush = () => {
    if (!word) return;
    const prev = tokens[tokens.length - 1];
    if (prev && (prev.op === '<<' || prev.op === '<<-') && !prev.delim) {
      prev.delim = word;
      heredocs.push(prev);
    }
    tokens.push({ word });
    word = null;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      flush();
      i++;
    } else if (c === '\n') {
      flush();
      tokens.push({ op: '\n' });
      i++;
      for (const h of heredocs.splice(0)) {
        const delim = h.delim.parts.map((p) => p.text || '').join('');
        const doc = readHeredoc(s, i, delim, h.op === '<<-');
        i = doc.next;
        h.body = doc.body;
        h.bodySubs = { parts: [], subs: [] };
        if (!h.delim.quoted) scanSubs(h.body, h.bodySubs);
      }
    } else if (c === '#' && !word) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '\\') {
      if (s[i + 1] !== '\n') lit(s[i + 1] === undefined ? '\\' : s[i + 1], true);
      i += 2;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) deny('command cannot be parsed');
      lit(s.slice(i + 1, end), true);
      i = end + 1;
    } else if (c === '$' && s[i + 1] === "'") {
      let end = i + 2;
      while (end < s.length && s[end] !== "'") end += s[end] === '\\' ? 2 : 1;
      if (end >= s.length) deny('command cannot be parsed');
      lit(decodeAnsi(s.slice(i + 2, end)), true);
      i = end + 1;
    } else if (c === '"') {
      lit('', true);
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') lit(s[i + 1], true);
          i += 2;
        } else if (s[i] === '$' || s[i] === '`') {
          const next = readExpansion(s, i, cur(), true);
          if (next === i) lit(s[i++], true);
          else i = next;
        } else lit(s[i++], true);
      }
      if (i >= s.length) deny('command cannot be parsed');
      i++;
    } else if (c === '$' || c === '`') {
      const next = readExpansion(s, i, cur());
      if (next === i) {
        lit(c, false);
        i++;
      } else i = next;
    } else if ((c === '<' || c === '>') && s[i + 1] === '(') {
      const end = closingParen(s, i + 2);
      cur().subs.push(s.slice(i + 2, end - 1));
      cur().parts.push({ variable: '(' });
      i = end;
    } else if (c === '(' && s[i + 1] === '(' && !word && arithmeticEnd(s, i) > 0) {
      // Arithmetic, where "<<" is a shift. Only substitutions inside it run commands.
      const end = arithmeticEnd(s, i);
      const w = { parts: [{ text: ':', quoted: true }], subs: [], quoted: true };
      scanSubs(s.slice(i + 2, end - 2), w);
      tokens.push({ word: w });
      i = end;
    } else if (';&|()<>'.includes(c)) {
      const op = OPERATORS.find((o) => s.startsWith(o, i));
      // "2>file": the digits are a file descriptor, not an argument.
      if (word && (c === '<' || c === '>') && !word.quoted && /^\d+$/.test(word.parts.map((p) => p.text).join(''))) word = null;
      flush();
      tokens.push({ op });
      i += op.length;
    } else {
      lit(c, false);
      i++;
    }
  }
  flush();
  return tokens;
}

const REDIRECTS = new Set(['<', '>', '>>', '>&', '<&', '&>', '&>>', '>|', '<>', '<<', '<<-', '<<<']);

const BLOCK_START = ['if', 'while', 'until', '{'];
const BLOCK_END = ['fi', 'done', 'esac', '}'];
const BLOCK_PART = [...BLOCK_START, 'then', 'do', 'else', 'elif'];
const isPipe = (op) => op === '|' || op === '|&';
const rawText = (w) => w.parts.map((p) => p.text || '$').join('');
const bareText = (w) => (w.quoted ? '' : rawText(w)); // a quoted word is never a keyword

/** Can a keyword follow these words? Yes after nothing, "!", "time", "function NAME" and "coproc [NAME]". */
function keywordCanFollow(words) {
  if (words.length > 4) return false;
  const lead = words.map(rawText);
  while (['!', 'time', '-p'].includes(lead[0])) lead.shift();
  return !lead.length || (lead[0] === 'function' && lead.length === 2) || (lead[0] === 'coproc' && lead.length <= 2);
}

/**
 * Simple commands, each with the operators around it. Extra items: {group} for "(" and ")", {keyword} for a word such as
 * "then", {branch} for the start of a case branch. opens / closes mark a block, always one that is sure to run. background marks the first item of a
 * list that ends in "&": all of it runs in one subshell, which a {group: ')'} item ends.
 */
function parseCommands(src) {
  const items = [];
  const fresh = (before) => ({ words: [], redirects: [], inputs: [], subs: [], before, after: ';' });
  let cmd = fresh(';');
  const tokens = tokenize(src);
  let start = 0; // first item of the current list
  const outer = []; // the same for the enclosing blocks and groups
  const leave = () => (start = outer.length ? outer.pop() : items.length);
  const end = (op) => {
    cmd.after = op;
    if (cmd.words.length || cmd.redirects.length || cmd.subs.length) items.push(cmd);
    else if (op === '\n') return; // a line break after "|" or "&&" continues the list
    cmd = fresh(op);
    if (op === '&&' || op === '||' || isPipe(op)) return;
    if (op === '&' && items.length > start) {
      items[start].background = true;
      items.push({ group: ')' });
    }
    start = items.length;
  };
  let cases = 0;
  // Case patterns are not commands. Skips them, up to their ")"; stops at "esac".
  const skipPattern = (i, before) => {
    const branch = { branch: true, before, isDefault: false };
    for (; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.word) {
        const text = bareText(t.word);
        if (text === 'esac') return i - 1;
        if (text === '*') branch.isDefault = true;
        cmd.subs.push(...t.word.subs);
      } else if (t.op === ')') break;
    }
    items.push(branch);
    start = items.length;
    return i;
  };
  const lastTestEnd = tokens.findLastIndex((t) => t.word && bareText(t.word) === ']]');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.word) {
      const next = tokens[i + 1];
      const text = bareText(t.word);
      const first = keywordCanFollow(cmd.words);
      if (first && BLOCK_PART.includes(text)) {
        const opens = BLOCK_START.includes(text);
        if (opens) outer.push(start);
        const last = items[items.length - 1];
        const isFunction = cmd.words.length > 0 || (!!last && last.group === ')');
        items.push(Object.assign(cmd, { words: [], keyword: text, opens, always: text === '{' && !isFunction }));
        cmd = fresh(isPipe(cmd.before) ? cmd.before : ';');
        start = items.length;
        continue;
      }
      if (next && next.op === '(' && /^[A-Za-z_]\w*\+?=$/.test(text)) {
        // An array: its elements are data, and its value is not tracked.
        const array = { parts: [...t.word.parts, { variable: '{', quoted: true }], subs: [] };
        for (i += 2; i < tokens.length && tokens[i].op !== ')'; i++) if (tokens[i].word) array.subs.push(...tokens[i].word.subs);
        cmd.words.push(array);
        cmd.subs.push(...array.subs);
        continue;
      }
      if (first && ['for', 'select', 'case'].includes(text)) {
        cmd.words = [];
        cmd.opens = true;
        outer.push(start);
      } else if (first && BLOCK_END.includes(text)) {
        cmd.closes = true;
        leave();
        if (cases && text === 'esac') cases--;
      }
      cmd.words.push(t.word);
      cmd.subs.push(...t.word.subs);
      if (first && text === '[[' && i < lastTestEnd) {
        // Operators inside [[ ]] belong to the test.
        do {
          const w = tokens[++i].word;
          if (!w) continue;
          cmd.words.push(w);
          cmd.subs.push(...w.subs);
        } while (!tokens[i].word || bareText(tokens[i].word) !== ']]');
      } else if (cmd.opens && text === 'in' && cmd.words.length === 3 && rawText(cmd.words[0]) === 'case') {
        cases++;
        end(';');
        i = skipPattern(i + 1, ';');
      }
    } else if (cases && /^;[;&]/.test(t.op)) {
      end(t.op);
      cmd = fresh(';');
      i = skipPattern(i + 1, t.op);
    } else if (REDIRECTS.has(t.op)) {
      const target = tokens[i + 1] && tokens[i + 1].word;
      if (!target) continue;
      i++;
      cmd.subs.push(...target.subs);
      if (t.op === '<<' || t.op === '<<-') {
        cmd.inputs.push({ text: t.body || '' });
        cmd.subs.push(...(t.bodySubs ? t.bodySubs.subs : []));
      } else if (t.op === '<<<') cmd.inputs.push({ word: target });
      else cmd.redirects.push({ op: t.op, word: target });
    } else if (t.op === '(') {
      if (cmd.words.length) end(';');
      items.push({ group: '(', before: cmd.before });
      cmd = fresh(';');
      outer.push(start);
      start = items.length;
    } else if (t.op === ')') {
      end(';');
      items.push({ group: ')' });
      leave();
    } else end(t.op);
  }
  end(';');
  return items;
}

// ---------------------------------------------------------------- command analysis

/** "{" then "," or ".." then "}". Written without a regex, which would be quadratic on long words. */
function hasBraces(s) {
  const open = s.indexOf('{');
  if (open < 0) return false;
  const seps = [s.indexOf(',', open), s.indexOf('..', open)].filter((n) => n >= 0);
  return seps.length > 0 && s.indexOf('}', Math.min(...seps)) >= 0;
}

/**
 * The words one shell word becomes: a known unquoted value is split at white space, and nothing at all is left of an
 * empty one. argument: "a=$X" here is not an assignment. dynamic: part of the text is unknown. loose: that part may stand for several words.
 */
function expandWords(word, st, split = true, argument = false) {
  const out = [];
  let cur;
  const begin = () => out.push((cur = { s: '', dynamic: false, loose: false, glob: -1, brace: false, quoted: false }));
  begin();
  // The value of an assignment is never split, and "~" is expanded at its start.
  const assigns = !argument && ASSIGNMENT.test(rawText(word));
  if (assigns) split = false;
  const valueAt = assigns ? word.parts.findIndex((p) => p.text === '=') + 1 : 0;
  const add = (text, quoted) => {
    spend(1 + text.length);
    if (!quoted && cur.glob < 0 && /[*?[]/.test(text)) cur.glob = cur.s.length + text.search(/[*?[]/);
    cur.s += text;
  };
  word.parts.forEach((p, idx) => {
    if (p.quoted) cur.quoted = true;
    if (p.variable !== undefined) {
      const name = p.variable;
      let value = null;
      const known = st.vars.get(name);
      if (known) value = known.length === 1 ? known[0] : null;
      else if (name === 'HOME') value = os.homedir();
      else if (name === 'PWD' && !st.unknownDir && st.dirs.length === 1) value = st.dirs[0];
      if (value === null) {
        cur.dynamic = true;
        if (!p.quoted || '@*{'.includes(name)) cur.loose = true;
        cur.s += `$${name}`;
      } else if (p.quoted || !split) add(value, p.quoted);
      else {
        value.split(/\s+/).forEach((piece, k) => {
          if (k) begin();
          add(piece, false);
        });
      }
      return;
    }
    let text = p.text;
    if (!p.quoted) {
      if ((idx === 0 || idx === valueAt) && text === '~') {
        const next = word.parts[idx + 1];
        if (!next || (next.text || '').startsWith('/')) text = os.homedir();
        else cur.dynamic = true;
      }
      if (text === '{' || text === '}') cur.brace = true;
    }
    add(text, p.quoted || text !== p.text);
  });
  for (const w of out) w.brace = w.brace && hasBraces(w.s);
  return split ? out.filter((w) => w.s !== '' || w.quoted) : out;
}

/** For assignments, redirect targets and here-strings, which are never split. */
const expand = (word, st) => expandWords(word, st, false)[0];

const plain = (s) => ({ s, dynamic: false, loose: false, glob: -1, brace: false });

function braceExpand(s, depth = 0) {
  spend(s.length);
  if (depth > 6 || s.length > MAX_BRACE_WORD) deny('brace expansion too large to check');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let level = 0;
    const commas = [];
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') level++;
      else if (s[j] === ',' && level === 1) commas.push(j);
      else if (s[j] === '}' && --level === 0) {
        if (!commas.length) {
          if (s.slice(i, j).includes('..')) deny('brace range cannot be checked');
          break;
        }
        const cuts = [i, ...commas, j];
        const out = [];
        for (let k = 0; k + 1 < cuts.length; k++) {
          out.push(...braceExpand(s.slice(0, i) + s.slice(cuts[k] + 1, cuts[k + 1]) + s.slice(j + 1), depth + 1));
          if (out.length > 64) deny('brace expansion too large to check');
        }
        return out;
      }
    }
  }
  return [s];
}

const baseName = (s) => s.slice(s.lastIndexOf('/') + 1);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh']);
const INTERPRETERS = /^(python[\d.]*|perl|ruby|node|nodejs|php)$/;
const DOWNLOADERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'xh']);
const DENIED = new Map(
  [
    ['privilege escalation', ['sudo', 'sudoedit', 'doas', 'su', 'pkexec', 'run0', 'runuser']],
    ['system package manager', ['apt', 'apt-get', 'aptitude', 'dpkg', 'snap']],
    ['forge CLI acts on a remote', ['gh', 'glab']],
    ['container engine', ['docker', 'podman']],
    ['service or power control', ['systemctl', 'service', 'shutdown', 'reboot', 'poweroff', 'halt', 'telinit']],
    ['scheduled jobs or account change', ['crontab', 'at', 'chsh', 'passwd']],
    ['remote access', ['ssh', 'sftp']],
    ['publishes a package', ['twine']],
  ].flatMap(([why, names]) => names.map((n) => [n, why]))
);

function record(st, name) {
  st.programs.add(/^[\w.+[-]{1,40}$/.test(name) ? name : '?');
}

/** Skip leading options. valueOpts take the next word. Returns the index of the first operand. */
function skipOptions(args, valueOpts = []) {
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i].s;
    if (a === '--') return i + 1;
    if (a.length < 2 || a[0] !== '-') break;
    if (valueOpts.includes(a)) i++;
  }
  return i;
}

function analyzeScript(src, st, depth) {
  if (depth > MAX_DEPTH) deny('command nesting too deep to check');
  spend(5 * src.length);
  const { skipped, link, block } = st;
  Object.assign(st, { skipped: null, block: null, test: null });
  const groups = [];
  const enter = () => {
    groups.push(Object.assign({}, st));
    Object.assign(st, fork(st), { skipped: null, block: null, test: null });
  };
  // Pipelines go through groups and blocks: "{ curl x; } | sh" and "curl x | (sh)".
  let pipeline = [];
  let feeding = []; // what the enclosing block reads from
  const seen = [];
  const scopes = [];
  const open = (before) => {
    scopes.push({ feeding, start: seen.length, pipeline });
    if (isPipe(before)) feeding = pipeline;
  };
  const close = () => {
    const scope = scopes.pop() || { feeding: [], start: 0, pipeline: [] };
    const inner = seen.slice(scope.start).flat();
    spend(inner.length);
    pipeline = [...scope.pipeline, inner];
    feeding = scope.feeding;
  };
  for (const item of parseCommands(src)) {
    if (item.group === ')') {
      Object.assign(st, groups.pop() || {});
      close();
      continue;
    }
    if (!isPipe(item.before)) pipeline = feeding;
    if (item.keyword !== 'then') joinList(st, item.before);
    if ((item.before === ';' || item.before === '\n' || item.before === '||') && st.fallback.length) {
      st.dirs = [...new Set([...st.dirs, ...st.fallback])];
      st.fallback = [];
    }
    if (item.background) {
      open(item.before);
      enter();
    }
    if (item.group === '(') {
      open(item.before);
      enter();
      continue;
    }
    if (item.opens) open(item.before);
    trackBlock(st, item);
    if (item.branch) continue;
    for (const sub of item.subs) analyzeScript(sub, fork(st), depth + 1);
    if (item.keyword) continue;
    // Assignments alone on a line take effect from left to right.
    const words = item.words.length && bareText(item.words[0]) === '!' ? item.words.slice(1) : item.words;
    const alone = words.length > 1 && words.every((w) => ASSIGNMENT.test(rawText(w)));
    const steps = alone ? words.map((w, k) => Object.assign({}, item, { words: [w], redirects: k ? [] : item.redirects, inputs: [] })) : [item];
    for (const step of steps) {
      // A name with several possible values: every one of them has to be acceptable.
      const states = choices(step, st);
      const program = step.words.findIndex((w) => !ASSIGNMENT.test(rawText(w)) && !KEYWORDS.has(rawText(w)));
      const plainArgs = program >= 0 && !DECLARES.has(rawText(step.words[program]));
      const runs = states.map((s) => {
        const argv = step.words.flatMap((w, k) => expandWords(w, s, true, plainArgs && k > program));
        for (const r of step.redirects) checkRedirect(r, expand(r.word, s), s);
        const inputs = step.inputs.map((x) => (x.word ? expand(x.word, s).s : x.text));
        analyzeArgv(argv, s, { depth, inputs, pipeline, item: step });
        spend(argv.length);
        const downloaded = argv.some((a) => DOWNLOADERS.has(baseName(a.s))) || step.subs.some(downloads);
        return { argv, inputs, downloaded };
      });
      if (states.length > 1) merge(st, states, step);
      if (item.closes) close();
      else {
        pipeline = [...pipeline, runs];
        spend(pipeline.length);
        seen.push(runs);
      }
    }
    st.test = emptyTest(item);
  }
  joinList(st, ';');
  Object.assign(st, { skipped, link, block });
}

/** For [ -z "$D" ] and [ -n "$D" ]: the name, and whether success means that it is empty. */
function emptyTest(item) {
  const words = item.words || [];
  if (detached(item) || !words.length || !['[', '[[', 'test'].includes(rawText(words[0]))) return null;
  if (words.length !== (rawText(words[0]) === 'test' ? 3 : 4)) return null;
  const flag = rawText(words[1]);
  const parts = words[2].parts.filter((p) => p.text !== '');
  if ((flag !== '-z' && flag !== '-n') || parts.length !== 1 || !/^[A-Za-z_]/.test(parts[0].variable || '')) return null;
  return { name: parts[0].variable, empty: flag === '-z' };
}

/** The variables after a test succeeded or failed. */
function afterTest(vars, test, success) {
  const out = copyMap(vars);
  if (vars.exited) out.exited = true;
  if (!test) return out;
  const values = vars.get(test.name) || initial(test.name);
  out.set(test.name, values.filter((v) => v === null || (v === '') === (test.empty === success)));
  return out;
}

/**
 * "&&" and "||": st.vars is what the next command sees, st.skipped what holds when it does not run. Both are possible
 * once the list ends. After "||" st.skipped is the successful outcome, which a further operator has to join first.
 */
function joinList(st, op) {
  if (isPipe(op)) return;
  const { skipped, link, test } = st;
  Object.assign(st, { skipped: null, link: op, test: null });
  if (op !== '&&' && op !== '||') {
    if (skipped) st.vars = unionVars(st.vars, skipped);
    return;
  }
  const also = (vars) => (skipped ? unionVars(vars, skipped) : vars);
  const passed = afterTest(st.vars, test, true);
  const failed = afterTest(st.vars, test, false);
  if (op === '&&') {
    st.vars = link === '||' ? also(passed) : passed;
    st.skipped = also(failed);
  } else {
    st.vars = also(failed);
    st.skipped = link === '||' ? also(passed) : passed;
  }
}

/** Values after a block: those of any branch, and the earlier ones unless some branch always runs in this shell. */
function trackBlock(st, item) {
  const b = st.block;
  if (item.opens) {
    const { vars, skipped, link } = st;
    const first = item.words.length ? rawText(item.words[0]) : '';
    const loop = ['while', 'until'].includes(item.keyword) || first === 'for' || first === 'select' || !!(b && b.loop);
    st.block = { up: b, loop, before: vars, entry: vars, out: null, inBranch: !!item.keyword, complete: !!item.always, piped: isPipe(item.before), dirs: st.dirs, skipped, link };
    Object.assign(st, { vars: copyMap(vars), skipped: null, test: null });
  } else if (!b) return;
  else if (item.keyword === 'then') {
    // After "if a && D=x" the branch runs only when all of the list did.
    const { skipped, link, test } = st;
    const passed = afterTest(st.vars, test, true);
    const failed = afterTest(st.vars, test, false);
    st.vars = link === '||' && skipped ? unionVars(passed, skipped) : passed;
    b.entry = skipped ? unionVars(failed, skipped) : failed;
    Object.assign(st, { skipped: null, link: ';', test: null });
  } else if (item.branch || item.keyword === 'else' || item.keyword === 'elif') {
    const { vars } = st;
    if (b.inBranch) b.out = b.out ? unionVars(b.out, vars) : vars;
    st.vars = item.before === ';&' || item.before === ';;&' ? unionVars(b.entry, vars) : copyMap(b.entry);
    b.inBranch = true;
    b.complete = b.complete || item.isDefault || item.keyword === 'else';
  } else if (item.closes) {
    if (b.out) st.vars = unionVars(st.vars, b.out);
    if (!b.complete) st.vars = unionVars(st.vars, b.entry);
    if (b.piped || isPipe(item.after)) {
      st.vars = unionVars(st.vars, b.before);
      st.dirs = [...new Set([...st.dirs, ...b.dirs])];
    }
    Object.assign(st, { block: b.up, skipped: b.skipped, link: b.link });
  }
}

const MAX_CHOICES = 16;

function namesIn(item) {
  const words = item.words.concat(item.redirects.map((r) => r.word), item.inputs.map((x) => x.word).filter(Boolean));
  return new Set(words.flatMap((w) => w.parts.map((p) => p.variable)).filter(Boolean));
}

/** One state per combination of the values this command can see; [st] itself in the usual case. */
function choices(item, st) {
  let states = [st];
  for (const name of namesIn(item)) {
    const values = st.vars.get(name);
    if (!values || values.length < 2 || values.includes(null) || states.length * values.length > MAX_CHOICES) continue;
    states = states.flatMap((s) =>
      values.map((v) => {
        const one = Object.assign(fork(s), { fallback: s.fallback });
        one.vars.set(name, [v]);
        return one;
      })
    );
  }
  return states;
}

function merge(st, states, item) {
  const split = [...namesIn(item)].map((n) => [n, st.vars.get(n)]).filter(([, v]) => v && v.length > 1);
  const vars = states.map((s) => s.vars).reduce(unionVars);
  Object.assign(st, states[states.length - 1], {
    vars,
    dirs: [...new Set(states.flatMap((s) => s.dirs))],
    fallback: [...new Set(states.flatMap((s) => s.fallback))],
    unknownDir: states.some((s) => s.unknownDir),
  });
  // The values were only pinned for the check.
  for (const [name, values] of split) st.vars.set(name, union(values, st.vars.get(name)));
}

/** Possible values, null meaning "anything". */
function union(a, b) {
  const all = [...new Set([...(a || []), ...(b || [])])];
  return all.includes(null) || all.length > MAX_CHOICES ? [null] : all;
}

/** The values of a name the script has not set. */
const initial = (name) => [process.env[name] === undefined ? '' : process.env[name]];

function copyMap(map) {
  spend(10 + map.size);
  return new Map(map);
}

function unionVars(a, b) {
  if (a.exited || b.exited) return copyMap(a.exited ? b : a);
  spend(b.size);
  const out = copyMap(a);
  for (const [name, values] of b) if (a.get(name) !== values) out.set(name, union(a.get(name) || initial(name), values));
  for (const [name, values] of a) if (!b.has(name)) out.set(name, union(values, initial(name)));
  return out;
}

function fork(st) {
  return Object.assign({}, st, { vars: copyMap(st.vars), aliases: copyMap(st.aliases), fallback: [] });
}

function checkRedirect(r, target, st) {
  if (r.op === '<' || r.op === '<&' || (r.op === '>&' && /^(\d+|-)$/.test(target.s))) return;
  if (target.dynamic || target.glob >= 0) return;
  for (const dir of st.dirs) {
    if (st.unknownDir && !path.isAbsolute(target.s)) return;
    for (const v of pathViews(dir, target.s)) {
      if (isGitProtected(v.real) || isGitProtected(v.lexical)) deny('writes to git config or hooks');
      if (isCredentialPath(v.real)) deny('writes to a credential path');
      if (/^\/dev\/(sd|hd|vd|nvme|mmcblk|disk|mapper)/.test(v.real)) deny('writes to a device');
    }
  }
}

const ASSIGNMENT = /^([A-Za-z_]\w*)(\[[^\]]*\]\+?|\+?)=([\s\S]*)$/; // NAME=x, NAME+=x, NAME[i]=x
const DECLARES = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);
const KEYWORDS = new Set([...BLOCK_END, '!', 'coproc', 'function']);

function analyzeArgv(argv, st, ctx) {
  if (ctx.depth > MAX_DEPTH) deny('command nesting too deep to check');
  spend(50);
  let i = 0;
  // The NAME in "function NAME" is not a program.
  for (; i < argv.length && KEYWORDS.has(argv[i].s); i++) if (argv[i].s === 'function') i++;
  const assigned = [];
  while (i < argv.length && ASSIGNMENT.test(argv[i].s)) assigned.push(argv[i++]);
  if (i >= argv.length) {
    for (const a of assigned) setVar(st, a, ctx.item);
    return;
  }
  const head = argv[i];
  const args = argv.slice(i + 1);
  const name = baseName(head.s);
  if (head.glob >= 0 && name !== '[' && name !== '[[') deny('program name is a glob');
  if (head.dynamic && (name.includes('$') || !head.s.includes('/'))) deny('program name cannot be determined');
  record(st, name);
  const run = (rest, extra) => analyzeArgv(rest, st, Object.assign({}, ctx, { depth: ctx.depth + 1, wrapped: true }, extra));
  const script = (text, into) => analyzeScript(text, into || fork(st), ctx.depth + 1);

  if (DENIED.has(name)) deny(`${name}: ${DENIED.get(name)}`);
  if (/^mkfs(\.|$)/.test(name)) deny('mkfs: formats a device');

  if (DECLARES.has(name)) {
    for (const a of args) if (ASSIGNMENT.test(a.s)) setVar(st, a, ctx.item);
    return;
  }
  if (name === 'cd' || name === 'pushd' || name === 'popd') return changeDir(name, args, st, ctx.item);
  if (name === 'case') return;
  if (name === 'exit') {
    if (!detached(ctx.item) && !ctx.wrapped) st.vars.exited = true; // nothing after this sees these values
    return;
  }
  if (name === 'for' || name === 'select' || name === 'read' || name === 'unset') {
    const loop = name === 'for' || name === 'select';
    const again = loop && args.length && st.block && st.block.up && st.block.up.loop ? st.vars.get(args[0].s) : null;
    for (const a of loop ? args.slice(0, 1) : args) st.vars.set(a.s, [null]);
    if (loop && args[1] && args[1].s === 'in') {
      const list = args.slice(2);
      const known = list.length && list.every((a) => !a.dynamic && a.glob < 0 && !a.brace);
      if (known) st.vars.set(args[0].s, union(again, list.map((a) => a.s)));
    }
    return;
  }
  if (name === 'alias') {
    for (const a of args) if (a.s.includes('=')) script(a.s.slice(a.s.indexOf('=') + 1));
    return;
  }
  if (name === 'trap') {
    if (args.length) script(args[args[0].s === '--' && args[1] ? 1 : 0].s);
    return;
  }

  if (SHELLS.has(name)) return shell(args, st, ctx, script);
  if (INTERPRETERS.test(name)) {
    const m = args.findIndex((a) => a.s === '-m');
    if (m >= 0 && args[m + 1] && args[m + 1].s === 'twine') deny('twine: publishes a package');
    if (args.every((a) => a.s.startsWith('-')) && fedByDownload(ctx)) deny('runs downloaded code');
    if (ctx.item && ctx.item.subs.some(downloads)) deny('runs downloaded code');
    return;
  }
  if (name === 'source' || name === '.') {
    if (ctx.item && ctx.item.subs.some(downloads)) deny('runs downloaded code');
    return;
  }
  if (name === 'eval') {
    if (ctx.item && ctx.item.subs.some(downloads)) deny('runs downloaded code');
    if (args.some((a) => a.dynamic)) deny('eval of text that cannot be determined');
    return script(args.map((a) => a.s).join(' '), detached(ctx.item) ? null : st);
  }

  switch (name) {
    case 'env': {
      let j = 0;
      for (; j < args.length; j++) {
        const a = args[j].s;
        if (a === '-S' || a === '--split-string') return script(args.slice(j + 1).map((x) => x.s).join(' '));
        if (a.startsWith('--split-string=') || /^-S./.test(a)) {
          return script([a.replace(/^(--split-string=|-S)/, ''), ...args.slice(j + 1).map((x) => x.s)].join(' '));
        }
        if (a === '-C' || a === '--chdir') {
          st.unknownDir = true;
          j++;
        } else if (a.startsWith('--chdir=')) st.unknownDir = true;
        else if (a === '-u' || a === '--unset') j++;
        else if (!a.startsWith('-') && !ASSIGNMENT.test(a)) break;
      }
      return run(args.slice(j));
    }
    case 'nohup':
    case 'setsid':
    case 'builtin':
    case 'busybox':
    case 'unbuffer':
    case 'npx':
    case 'bunx':
      return run(args.slice(skipOptions(args, ['-p', '--package'])));
    case 'nice':
      return run(args.slice(skipOptions(args, ['-n', '--adjustment'])));
    case 'ionice':
      return run(args.slice(skipOptions(args, ['-c', '-n', '-p'])));
    case 'stdbuf':
      return run(args.slice(skipOptions(args, ['-i', '-o', '-e'])));
    case 'time':
      return run(args.slice(skipOptions(args, ['-o', '-f', '--output', '--format'])));
    case 'exec':
      return run(args.slice(skipOptions(args, ['-a'])));
    case 'command':
      if (args.some((a) => /^-[a-zA-Z]*[vV]/.test(a.s))) return;
      return run(args.slice(skipOptions(args)));
    case 'timeout': {
      const j = skipOptions(args, ['-s', '--signal', '-k', '--kill-after']);
      return run(args.slice(j + 1));
    }
    case 'watch':
      return script(args.slice(skipOptions(args, ['-n', '--interval'])).map((a) => a.s).join(' '));
    case 'flock': {
      const c = args.findIndex((a) => a.s === '-c' || a.s === '--command');
      if (c >= 0) return args[c + 1] && script(args[c + 1].s);
      return run(args.slice(skipOptions(args, ['-w', '--timeout', '-E']) + 1));
    }
    case 'xargs': {
      const j = skipOptions(args, ['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs']);
      const rest = args.slice(j);
      if (!rest.length) return;
      // Extra arguments arrive on stdin; mark that they are unknown.
      return run(rest.concat({ s: '$stdin', dynamic: true, loose: true, glob: -1, brace: false }));
    }
    case 'find':
      return findCommand(args, st, run);
    case 'rm':
      return removeCommand(args, st);
    case 'git':
      return gitCommand(args, st, ctx, run, script);
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return packageManager(name, args, run);
    case 'cargo': {
      const j = skipOptions(args.filter((a) => !a.s.startsWith('+')), ['--config', '--color', '--manifest-path', '-Z', '-C']);
      const sub = args.filter((a) => !a.s.startsWith('+'))[j];
      if (sub && sub.s === 'publish') deny('cargo publish: publishes a package');
      return;
    }
    case 'dd':
      for (const a of args) {
        if (/^of=\/dev\/(?!null$|zero$|stdout$|stderr$)/.test(a.s.replace(/\/+/g, '/'))) deny('dd: writes to a device');
      }
      return;
    case 'init':
      if (args.some((a) => /^[06]$/.test(a.s))) deny('init: power control');
      return;
    case 'scp':
    case 'rsync':
      if (args.some((a) => !a.s.startsWith('-') && /^(rsync:\/\/|scp:\/\/|[^/=]+:)/.test(a.s))) deny(`${name}: copies to or from a host`);
      return;
    default:
  }
}

/** Part of a pipeline: it runs in a subshell, so the parent shell is unchanged. */
const detached = (item) => !!item && (isPipe(item.before) || isPipe(item.after));

/**
 * vars maps a name to its possible values; [null] when it could be anything. In a loop the earlier values stay
 * possible: "break" and the loop's condition can leave the body at any point.
 */
function setVar(st, word, item) {
  const m = ASSIGNMENT.exec(word.s);
  const value = [word.dynamic || m[2] || word.glob >= 0 ? null : m[3]];
  const old = st.vars.get(m[1]);
  if (detached(item)) st.vars.set(m[1], union(old || initial(m[1]), value));
  else st.vars.set(m[1], st.block && st.block.loop ? union(old, value) : value);
}

function downloads(sub) {
  return /(^|[\s;&|(/"'])(curl|wget|fetch|xh)([\s;&|)"']|$)/.test(sub);
}

function fedByDownload(ctx) {
  spend(20 * ctx.pipeline.length);
  return ctx.pipeline.some((runs) => runs.some((p) => p.downloaded));
}

function shell(args, st, ctx, script) {
  let j = 0;
  let inline = false;
  let stdin = false;
  for (; j < args.length; j++) {
    const a = args[j].s;
    if (a === '--') {
      j++;
      break;
    }
    if (a.length < 2 || (a[0] !== '-' && a[0] !== '+')) break;
    if (a === '--command') inline = true;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      inline = inline || a.includes('c');
      stdin = stdin || a.includes('s');
    }
    if (/^[-+][a-zA-Z]*[oO]$/.test(a) || a === '--rcfile' || a === '--init-file') j++;
  }
  if (ctx.item && ctx.item.subs.some(downloads)) deny('runs downloaded code');
  if (inline) {
    const text = args[j];
    if (!text) return;
    if (text.dynamic && /^\$[^ ]*$/.test(text.s)) deny('shell script text cannot be determined');
    return script(text.s);
  }
  if (j < args.length && !stdin) return; // a script file; its contents are not inspected
  if (fedByDownload(ctx)) deny('pipes a download into a shell');
  for (const text of ctx.inputs) script(text);
  for (const text of pipedText(ctx.pipeline)) script(text);
}

/** Text that visibly reaches the end of a pipeline: echo, printf, heredoc or here-string, also through cat and tee. */
function pipedText(pipeline) {
  const out = [];
  for (let k = pipeline.length - 1; k >= 0; k--) {
    let passes = false;
    for (const { argv, inputs } of pipeline[k]) {
      const name = argv.length ? baseName(argv[0].s) : '';
      const operands = argv.slice(1).map((a) => a.s);
      if (name === 'echo' || name === 'printf') out.push(decodeAnsi(operands.filter((a) => !/^-[neE]+$/.test(a)).join(' ')));
      else if (name === 'tee' || (name === 'cat' && (operands.includes('-') || operands.every((a) => a.startsWith('-'))))) {
        if (inputs.length) out.push(...inputs);
        else passes = true;
      }
    }
    if (!passes) break;
  }
  return out;
}

function changeDir(name, args, st, item) {
  // A cd in a pipeline does not move the parent shell.
  if (detached(item)) return;
  const rest = args.slice(skipOptions(args));
  const target = rest[0] || plain(os.homedir());
  if (name === 'popd' || target.s === '-' || target.dynamic || target.glob >= 0 || target.brace || /^[+-]\d+$/.test(target.s)) {
    st.unknownDir = true;
    return;
  }
  if (path.isAbsolute(target.s)) st.unknownDir = false;
  const before = st.dirs;
  const next = [];
  let certain = true;
  for (const dir of before) {
    for (const v of pathViews(dir, target.s)) {
      next.push(v.real);
      let isDir = false;
      try {
        isDir = fs.statSync(v.real).isDirectory();
      } catch {
        /* not there yet */
      }
      if (!isDir) certain = false;
    }
  }
  const after = item ? item.after : ';';
  if (after === '||' || (!certain && after !== '&&')) st.dirs = [...new Set([...before, ...next])];
  else {
    st.dirs = [...new Set(next)];
    if (!certain) st.fallback = before;
  }
  if (st.dirs.length > 16) st.unknownDir = true;
}

/** rm -r / find -delete target: strictly inside cwd and not a .git. */
function checkRemoval(word, st, { allowRoot = false } = {}) {
  if (word.dynamic) deny('recursive remove of a target that cannot be determined');
  const targets = word.brace ? braceExpand(word.s) : [word.s];
  for (const t of targets) {
    if (t === '') continue; // removes nothing
    if (st.unknownDir && !path.isAbsolute(t)) deny('recursive remove from a directory that cannot be determined');
    const globbed = word.glob >= 0 || (word.brace && /[*?[]/.test(t));
    for (const dir of st.dirs) removalFrom(dir, t, globbed, st.cwdReal, allowRoot);
  }
}

function removalFrom(dir, target, globbed, cwdReal, allowRoot) {
  const full = joinRaw(dir, target);
  const split = (p) => p.split('/').filter((x, i) => i === 0 || x !== '');
  const parts = split(full);
  const inside = (real) => {
    if (!isInside(real, cwdReal)) deny('recursive remove outside the working directory');
    if (hasGitPart(path.relative(cwdReal, real))) deny('recursive remove of .git');
  };
  const isGlob = (p) => /[*?[]/.test(p);
  const own = path.isAbsolute(target) ? 0 : split(dir).length; // "[" in the folder's own name is not a pattern
  const g = globbed ? parts.findIndex((p, i) => i >= own && isGlob(p)) : -1;
  if (g >= 0) {
    const prefix = resolveReal(parts.slice(0, g).join('/') || '/');
    inside(prefix);
    const steps = parts.slice(g);
    for (const p of steps) {
      const fixed = p.toLowerCase().split(/[*?[]/)[0];
      const risky = isGlob(p) ? fixed !== '' && ('..'.startsWith(fixed) || '.git'.startsWith(fixed)) : fixed === '..' || fixed === '.git';
      if (risky) deny('glob can match .. or .git');
    }
    // rm removes a symlink that the last component matches; every folder before it is entered.
    if (!/\/$/.test(target)) steps.pop();
    walkGlob(prefix, steps, isGlob, inside);
    return;
  }
  const last = parts[parts.length - 1];
  let real;
  if (last === '.' || last === '..' || /\/$/.test(target)) real = resolveReal(full);
  else {
    // rm removes a symlink itself, so only the parent is followed.
    real = path.join(resolveReal(parts.slice(0, -1).join('/') || '/'), last);
  }
  inside(real);
  if (!allowRoot && real === cwdReal) deny('recursive remove of the working directory');
}

/** Call visit on the real path of every folder the pattern can enter. A "*" counts as matching every visible entry. */
function walkGlob(prefix, steps, isGlob, visit) {
  let level = [prefix];
  let seen = 0;
  for (const step of steps) {
    const next = new Set();
    for (const dir of level) {
      let names = [step];
      if (isGlob(step)) {
        try {
          names = fs.readdirSync(dir).filter((n) => step[0] === '.' || n[0] !== '.');
        } catch {
          names = []; // nothing to match
        }
      }
      seen += names.length;
      if (seen > MAX_GLOB_ENTRIES) deny('glob matches too many entries to check');
      spend(20 * names.length);
      for (const n of names) {
        const full = path.join(dir, n);
        try {
          if (!fs.statSync(full).isDirectory()) continue;
        } catch {
          continue;
        }
        const real = resolveReal(full);
        visit(real);
        next.add(real);
      }
    }
    level = [...next];
  }
}

function removeCommand(args, st) {
  let recursive = false;
  let options = true;
  const targets = [];
  const unknown = []; // words that may themselves be "-rf"; after "--" they cannot be
  for (const a of args) {
    if (options && a.s === '--') options = false;
    else if (options && a.s.length > 1 && a.s[0] === '-') {
      if (a.dynamic) deny('recursive remove with options that cannot be determined');
      recursive = recursive || (a.s.startsWith('--') ? '--recursive'.startsWith(a.s) : /[rR]/.test(a.s));
    } else {
      targets.push(a);
      if (options && a.dynamic && a.s.startsWith('$')) unknown.push(a);
    }
  }
  // A lone word such as "$f" is either one operand or an option without an operand. Both are harmless.
  const lone = targets.length === 1 && !targets[0].loose;
  if (!recursive && (!unknown.length || lone)) return;
  for (const t of targets) checkRemoval(t, st);
}

function findCommand(args, st, run) {
  let i = 0;
  let links = '-P';
  for (; i < args.length && /^-([HLP]|O\d)$/.test(args[i].s); i++) if (args[i].s[1] !== 'O') links = args[i].s;
  const starts = [];
  while (i < args.length && !/^[-(!),]/.test(args[i].s)) starts.push(args[i++]);
  if (!starts.length) starts.push(plain('.'));
  const expr = args.slice(i);
  let removes = expr.some((a) => a.s === '-delete');
  for (let k = 0; k < expr.length; k++) {
    if (!['-exec', '-execdir', '-ok', '-okdir'].includes(expr[k].s)) continue;
    let end = k + 1;
    while (end < expr.length && expr[end].s !== ';' && expr[end].s !== '+') end++;
    const sub = expr.slice(k + 1, end);
    if (sub.some((a) => ['rm', 'rmdir'].includes(baseName(a.s)))) removes = true;
    // "{}" is something under a start point, which is checked below.
    run(sub.filter((a) => a.s !== '{}'));
    k = end;
  }
  if (!removes) return;
  if (links === '-L' || expr.some((a) => a.s === '-follow')) deny('find removes files through symlinks');
  if (expr.some((a, k) => /^-i?name$/.test(a.s) && expr[k + 1] && expr[k + 1].s.toLowerCase() === '.git')) deny('removes .git');
  const filtered = expr.some((a) => /^-(i?name|i?path|i?regex|newer|[amc](time|min)|size|empty)$/.test(a.s));
  // With -H a start point that is a symlink is entered, as if it ended in "/".
  for (const s of starts) checkRemoval(links === '-H' ? Object.assign({}, s, { s: `${s.s}/` }) : s, st, { allowRoot: filtered });
}

function gitCommand(args, st, ctx, run, script) {
  const aliases = copyMap(st.aliases);
  let i = 0;
  let dirs = st.dirs;
  let unknownDir = st.unknownDir;
  for (; i < args.length; i++) {
    const a = args[i].s;
    if (a === '-C') {
      const d = args[++i];
      if (!d) return;
      if (d.dynamic || d.glob >= 0) unknownDir = true;
      else dirs = dirs.map((base) => resolveReal(joinRaw(base, d.s)));
    } else if (a === '-c' || a === '--config-env' || a.startsWith('--config-env=')) {
      const v = a.startsWith('--config-env=') ? a.slice(13) : (args[++i] || plain('')).s;
      const m = /^alias\.([^=]+?)(?:\.command)?=([\s\S]*)$/i.exec(v);
      if (m) aliases.set(m[1].toLowerCase(), a === '-c' ? m[2] : null);
    } else if (['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source'].includes(a)) i++;
    else if (!a.startsWith('-')) break;
  }
  const sub = args[i];
  if (!sub) return;
  if (sub.dynamic) deny('git subcommand cannot be determined');
  const rest = args.slice(i + 1);
  const word = sub.s.toLowerCase();
  if (word === 'push' || word === 'send-pack') deny('git push: changes a remote');
  const nonOption = rest.filter((a) => !a.s.startsWith('-')).map((a) => a.s);
  if ((word === 'lfs' || word === 'subtree') && nonOption.includes('push')) deny('git push: changes a remote');
  const scoped = () => Object.assign(fork(st), { dirs, unknownDir });
  if (word === 'config') {
    // A setting such as core.hooksPath runs a program the next time git is used, outside the sandbox.
    const reads = rest.some((a) => /^(--(get.*|list|show-.*)|-l)$/.test(a.s)) || ['get', 'list'].includes(nonOption[0]) || nonOption.length < 2;
    const writes = rest.some((a) => /^(--(add|unset.*|replace-all|edit|rename-section|remove-section)|-e)$/.test(a.s)) || ['set', 'unset', 'edit', 'rename-section', 'remove-section'].includes(nonOption[0]);
    if (writes || !reads) deny('git config: changes git settings');
    return;
  }
  if (word === 'submodule' && rest.some((a) => a.s === 'foreach')) {
    const k = rest.findIndex((a) => a.s === 'foreach');
    const cmd = rest.slice(k + 1).filter((a) => a.s !== '--recursive' && a.s !== '--quiet');
    return script(cmd.map((a) => a.s).join(' '), Object.assign(scoped(), { unknownDir: true }));
  }
  if (word === 'bisect' && rest[0] && rest[0].s === 'run') return run(rest.slice(1));
  if (word === 'rebase') {
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k].s;
      if ((a === '-x' || a === '--exec') && rest[k + 1]) script(rest[++k].s, scoped());
      else if (a.startsWith('--exec=')) script(a.slice(7), scoped());
    }
    return;
  }
  if (aliases.has(word)) {
    const value = aliases.get(word);
    if (value === null) deny('git alias that cannot be read');
    if (ctx.depth >= MAX_DEPTH) deny('command nesting too deep to check');
    if (value.startsWith('!')) return script(`${value.slice(1)} ${rest.map((a) => a.s).join(' ')}`, scoped());
    const words = tokenize(value).filter((t) => t.word).map((t) => expand(t.word, st));
    // Keep the -c aliases in force, so an alias of an alias is still followed.
    const next = Object.assign(scoped(), { aliases });
    return analyzeArgv([plain('git'), ...words, ...rest], next, Object.assign({}, ctx, { depth: ctx.depth + 1 }));
  }
}

function packageManager(name, args, run) {
  const valueOpts = ['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '-w', '--workspace', '--registry', '--tag', '--access', '--userconfig', '--otp', '--loglevel', '--cache'];
  const at = skipOptions(args, valueOpts);
  const rest = args.slice(at);
  if (!rest.length) return;
  const sub = rest[0].s;
  if (sub === 'publish') deny(`${name} publish: publishes a package`);
  const tail = rest.slice(1).map((a) => a.s);
  // After an option that is not listed above, this word may be its value and not the subcommand.
  const unsure = at > 0 && /^-[^=]*$/.test(args[at - 1].s) && args[at - 1].s !== '--';
  if ((unsure || ['npm', 'workspace', 'workspaces', 'recursive', '-r', 'run', 'multi'].includes(sub)) && tail.includes('publish')) {
    deny(`${name} publish: publishes a package`);
  }
  if (sub === 'exec' || sub === 'x' || sub === 'dlx') {
    const after = rest.slice(1);
    const c = after.findIndex((a) => a.s === '-c' || a.s === '--call');
    if (c >= 0 && after[c + 1]) return run([plain('sh'), plain('-c'), after[c + 1]]);
    return run(after.slice(skipOptions(after, ['-p', '--package'])));
  }
}

/** The command a tool call shows, as {script} or {argv}, or null. */
function visibleCommand(toolCall) {
  const raw = toolCall.rawInput;
  if (!raw || typeof raw !== 'object') return null;
  const cmd = raw.command !== undefined ? raw.command : raw.cmd;
  const extra = Array.isArray(raw.args) ? raw.args.map(String) : null;
  let out = null;
  if (Array.isArray(cmd) && cmd.length) {
    const argv = cmd.map(String);
    out = argv.length === 1 && /\s/.test(argv[0]) ? { script: argv[0] } : { argv: argv.concat(extra || []) };
  } else if (typeof cmd === 'string' && cmd.trim()) {
    out = extra && extra.length ? { argv: [cmd, ...extra] } : { script: cmd };
  }
  if (!out) return null;
  const dir = [raw.cwd, raw.workdir, raw.working_directory, raw.workingDirectory].find((d) => typeof d === 'string' && d);
  out.dir = dir || null;
  return out;
}

function checkCommand(command, cwd, cwdReal, programs) {
  const st = {
    cwdReal,
    dirs: command.dir ? pathViews(cwd, command.dir).map((v) => v.real) : [cwdReal],
    unknownDir: false,
    fallback: [],
    vars: new Map(),
    aliases: new Map(),
    skipped: null,
    link: ';',
    block: null,
    programs,
  };
  if (command.argv) {
    if (command.argv.join(' ').length > MAX_COMMAND) deny('command too long to check');
    analyzeArgv(command.argv.map(plain), st, { depth: 0, inputs: [], pipeline: [], item: null });
  } else analyzeScript(command.script, st, 0);
}

// ---------------------------------------------------------------- decision

const SECRETS = [
  /\b(bearer|basic|token)\s+[\w.+/=-]{8,}/gi,
  /\b[\w-]*(token|secret|password|passwd|api[_-]?key|authorization)[\w-]*\s*[=:]\s*\S+/gi,
  /\b(sk|pk|rk|ghp|gho|ghs|xox[abp]|xai|glpat|npm)[-_][\w-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /:\/\/[^/\s@]+@/g,
  /\b(?=[A-Za-z0-9+_=-]*\d)(?=[A-Za-z0-9+_=-]*[A-Za-z])[A-Za-z0-9+_=-]{32,}/g,
];

function oneLine(text) {
  let s = String(text).split(/[\r\n]/)[0];
  if (s.length > REDACT_LIMIT) {
    // Cut first: the patterns below are slow on long text. A token cut in half might not be recognised, so drop it.
    s = s.slice(0, REDACT_LIMIT);
    s = /\s/.test(s) ? `${s.replace(/\S*$/, '')}...` : '[redacted]';
  }
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  for (const re of SECRETS) s = s.replace(re, '[redacted]');
  return s.length > TITLE_LIMIT ? `${s.slice(0, TITLE_LIMIT - 3)}...` : s;
}

function toolTitle(toolCall, kind, command, programs, paths) {
  if (command) return oneLine(`${kind}: ${[...programs].join(', ') || '(unparsed command)'}`);
  if (kind === 'execute') return 'execute: (command not visible)';
  if (paths.length) return oneLine(`${kind}: ${paths.slice(0, 3).join(', ')}`);
  return oneLine(toolCall.title || kind);
}

function judge({ mode, cwd, sandboxed, kind, toolCall, command, programs, paths }) {
  const write = mode === 'write';
  const cwdReal = resolveReal(path.resolve(cwd));
  const hasDiff = Array.isArray(toolCall.content) && toolCall.content.some((c) => c && c.type === 'diff');
  if (kind === 'switch_mode') deny('mode switches are never approved');
  const readPaths = kind === 'search' ? paths.concat(patternPaths(toolCall)) : paths;
  const reading = kind === 'read' || kind === 'search' || kind === 'think';
  if (!write) {
    if (!reading) deny(`read mode does not allow ${kind}`);
    if (command) deny('read mode does not run commands');
    if (hasDiff) deny('read mode does not allow edits');
    checkRead(cwd, cwdReal, readPaths, kind);
    return 'read-only request';
  }
  if (command) checkCommand(command, cwd, cwdReal, programs);
  if (reading) {
    if (hasDiff) checkEdit(cwd, cwdReal, paths, 'edit');
    else checkRead(cwd, cwdReal, readPaths, kind);
    return 'read request';
  }
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    checkEdit(cwd, cwdReal, paths, kind);
    return 'all paths inside the working directory';
  }
  if (kind === 'execute' && command) return 'no blocked program found (best effort check)';
  if (!sandboxed) deny(`${kind === 'execute' ? 'command not visible' : `${kind} request`} and no sandbox`);
  if (hasDiff) checkEdit(cwd, cwdReal, paths, 'edit');
  return 'allowed because the agent is sandboxed';
}

const KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);

function decide({ mode, cwd, sandboxed, params } = {}) {
  const p = params || {};
  const toolCall = p.toolCall || {};
  const kind = KINDS.has(toolCall.kind) ? toolCall.kind : 'other';
  const options = Array.isArray(p.options) ? p.options : [];
  const pick = (k) => options.find((o) => o && o.kind === k && o.optionId != null);
  const programs = new Set();
  let command = null;
  let paths = [];
  let allowed = false;
  let reason;
  work = 0;
  try {
    command = visibleCommand(toolCall);
    paths = collectPaths(toolCall);
    reason = judge({ mode, cwd, sandboxed: !!sandboxed, kind, toolCall, command, programs, paths });
    allowed = true;
  } catch (e) {
    reason = e instanceof Deny ? e.message : 'request could not be checked';
  }
  const option = allowed ? pick('allow_once') : pick('reject_once') || pick('reject_always');
  let decision = allowed ? 'allow' : 'reject';
  if (allowed && !option) {
    decision = 'cancel';
    reason = 'no one-time allow option was offered';
  }
  const response = option
    ? { outcome: { outcome: 'selected', optionId: String(option.optionId) } }
    : { outcome: { outcome: 'cancelled' } };
  return { response, decision, reason: oneLine(reason), tool: toolTitle(toolCall, kind, command, programs, paths), kind };
}

module.exports = { decide };
