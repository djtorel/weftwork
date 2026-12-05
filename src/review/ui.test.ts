// story: e11s06
// The value of WEFTWORK_IMAGES (ui.ts): changed screenshot paths, before then
// after, joined by commas (unchanged pairs with matching SHA-256 are omitted
// and noted in the brief), bloat thresholds, and an error when a path holds a
// comma of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffShots, imagesValue, uiBloatSignals, uiPrompt, type Shots } from './ui.ts';

const shots = (phase: 'before' | 'after', files: { name: string; bytes?: number; sha256?: string }[], seconds?: number): Shots => ({
  phase,
  at: '',
  branch: 'b',
  base: 'x',
  fingerprint: 'f',
  ...(seconds === undefined ? {} : { seconds }),
  files: files.map((file) => ({ name: file.name, bytes: file.bytes ?? 8, sha256: file.sha256 ?? '0' })),
});

test('the changed paths, before then after, joined by commas; unchanged pairs are omitted', () => {
  const before = shots('before', [{ name: 'a.png', sha256: 'same' }, { name: 'changed.png', sha256: 'old' }]);
  const after = shots('after', [{ name: 'a.png', sha256: 'same' }, { name: 'changed.png', sha256: 'new' }, { name: 'b.png', sha256: 'added' }]);
  assert.deepEqual(imagesValue('/g/weftwork', { before, after }), {
    ok: true,
    value: '/g/weftwork/ui/before/changed.png,/g/weftwork/ui/after/changed.png,/g/weftwork/ui/after/b.png',
  });
  const diff = diffShots(before, after);
  assert.deepEqual(diff.unchanged, ['a.png']);
  const prompt = uiPrompt('/g/weftwork', { touched: ['web/a.html'], before, after });
  assert.match(prompt, /unchanged: 1 screenshot identical between before and after \(omitted\)/);
  assert.doesNotMatch(prompt, /\/a\.png/);
  assert.match(prompt, /\/before\/changed\.png/);
  assert.match(prompt, /\/after\/changed\.png/);
});

test('when every screenshot is unchanged, WEFTWORK_IMAGES is empty and the brief notes no visual diff', () => {
  const before = shots('before', [{ name: 'a.png', sha256: 'same' }, { name: 'b.png', sha256: 'same2' }]);
  const after = shots('after', [{ name: 'a.png', sha256: 'same' }, { name: 'b.png', sha256: 'same2' }]);
  assert.deepEqual(imagesValue('/g/weftwork', { before, after }), { ok: true, value: '' });
  const prompt = uiPrompt('/g/weftwork', { touched: ['web/a.html'], before, after });
  assert.match(prompt, /unchanged: all 2 screenshots identical between before and after/);
});

test('a comma in the folder: an error, since the list would split there (review round 1)', () => {
  const result = imagesValue('/g,h/weftwork', { before: null, after: shots('after', [{ name: 'a.png' }]) });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.error, /has a comma/);
});

test('uiBloatSignals flags captures over 20 PNGs, 25 MB total, or 120 s capture time', () => {
  const small = shots('after', Array.from({ length: 20 }, (_, i) => ({ name: `s${i}.png`, bytes: 100 })), 120);
  assert.deepEqual(uiBloatSignals(small), []);
  const bloated = shots(
    'after',
    Array.from({ length: 21 }, (_, i) => ({ name: `s${i}.png`, bytes: 2 * 1024 * 1024 })),
    125.4,
  );
  const signals = uiBloatSignals(bloated);
  assert.equal(signals.length, 3);
  assert.match(signals[0] ?? '', /21 PNGs/);
  assert.match(signals[1] ?? '', /MB total/);
  assert.match(signals[2] ?? '', /125\.4 s capture time/);
});
