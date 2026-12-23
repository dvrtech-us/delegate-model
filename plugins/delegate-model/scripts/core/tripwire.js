'use strict';

/**
 * Notice files that a mount cannot protect. A path that does not exist, or is a symlink, cannot be mounted
 * read-only, and placeholders would break the programs that read these files. So compare before and after.
 */

const fs = require('fs');
const path = require('path');

function state(p) {
  try {
    let real = null;
    try {
      real = fs.realpathSync(p); // also changes when a link higher up is replaced
    } catch {
      /* a link to nothing */
    }
    const link = fs.lstatSync(p).isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : null;
    if (link) return `${link}:${real}`;
    const st = fs.statSync(p);
    // An empty file or folder changes nothing. Agents with their own sandbox leave some behind as mount points.
    const empty = st.isDirectory() ? fs.readdirSync(p).length === 0 : st.size === 0;
    return empty ? 'absent' : `present:${real}`;
  } catch {
    return 'absent';
  }
}

/**
 * protectedPaths: settings the agent would load next time, reported when they appear or lead somewhere else.
 * What is in them is not compared: where they exist, a mount protects them.
 * watchedJson: files the agent must be able to write, where only some keys matter ({ path, pick }).
 * gitDirs: a new `commondir` would make git read its config and hooks from another folder. Git never adds one to an
 * existing repository, so it is also moved aside.
 */
function picked({ path: file, pick }) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    raw = '{}';
  }
  try {
    return JSON.stringify(pick(JSON.parse(raw || '{}')));
  } catch {
    return `unreadable:${raw}`;
  }
}

function arm({ protectedPaths, watchedJson, gitDirs }) {
  const watched = (watchedJson || []).map((w) => ({ w, was: picked(w) }));
  const settings = (protectedPaths || []).map((p) => ({ p, was: state(p) }));
  const common = (gitDirs || []).map((d) => path.join(d, 'commondir')).filter((p) => state(p) === 'absent');
  return function check() {
    const warnings = [];
    for (const { p, was } of settings) {
      if (state(p) !== was) warnings.push(`${p} was ${was === 'absent' ? 'created' : 'replaced'} during this run; check it before you start that agent again`);
    }
    for (const { w, was } of watched) {
      if (picked(w) !== was) warnings.push(`servers, tool approvals or trust in ${w.path} changed during this run; check them before you start that agent again`);
    }
    for (const p of common) {
      if (state(p) === 'absent') continue;
      const aside = `${p}.blocked-${Date.now()}`;
      try {
        fs.renameSync(p, aside);
        warnings.push(`${p} appeared during this run and would redirect git; it was moved to ${aside}`);
      } catch (err) {
        warnings.push(`${p} appeared during this run and would redirect git; remove it before using git here (${err.code})`);
      }
    }
    return warnings;
  };
}

module.exports = { arm };
