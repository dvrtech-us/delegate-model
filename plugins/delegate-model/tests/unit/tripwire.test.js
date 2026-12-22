'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { arm } = require('../../scripts/core/tripwire');

test('reports new or relinked settings and moves a new commondir aside', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-trip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (n) => path.join(dir, n);
  fs.writeFileSync(at('present'), '1');
  fs.symlinkSync('a', at('link'));
  const o = { protectedPaths: ['present', 'link', 'new', 'never'].map(at), gitDirs: [dir] };

  assert.deepStrictEqual(arm(o)(), []);
  const check = arm(o);
  fs.writeFileSync(at('present'), '2'); // a mount's job, not ours
  fs.writeFileSync(at('new'), 'x');
  fs.rmSync(at('link'));
  fs.symlinkSync('b', at('link'));
  fs.writeFileSync(at('commondir'), '/evil');
  const w = check();
  assert.strictEqual(w.length, 3);
  assert.ok(w.some((s) => s.includes(at('new')) && s.includes('created')));
  assert.ok(w.some((s) => s.includes(at('link')) && s.includes('replaced')));
  assert.ok(!fs.existsSync(at('commondir')));
  assert.strictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('commondir.blocked-')).length, 1);
});
