// story: stop-gate
// The stop_gate setting: what the Claude Code Stop hook runs at each stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveStopGate } from './stop-gate-setting.ts';

const file = (text: string) => ({ path: '/x/weftwork.yaml', text });

test('with no setting the Stop gate is off', () => {
  assert.deepEqual(resolveStopGate({ user: null, repo: null }), { ok: true, gate: { mode: 'off' } });
  assert.deepEqual(resolveStopGate({ user: file('budget:\n  max_failures: 3\n'), repo: file('') }), {
    ok: true,
    gate: { mode: 'off' },
  });
});

test('full and off are read from either file, and the repository file wins', () => {
  assert.deepEqual(resolveStopGate({ user: file('stop_gate: full\n'), repo: null }), { ok: true, gate: { mode: 'full' } });
  assert.deepEqual(resolveStopGate({ user: file('stop_gate: full\n'), repo: file('stop_gate: off\n') }), {
    ok: true,
    gate: { mode: 'off' },
  });
});

test('a fast mapping names the command to run at a stop', () => {
  const read = resolveStopGate({ user: null, repo: file("stop_gate:\n  fast: 'scripts/preflight.sh --fast'\n") });
  assert.deepEqual(read, { ok: true, gate: { mode: 'fast', command: 'scripts/preflight.sh --fast' } });
});

test('any other value is an error that names the file', () => {
  for (const text of ['stop_gate: on\n', 'stop_gate: true\n', 'stop_gate:\n  fast: ""\n', 'stop_gate:\n  fast: x\n  full: y\n', 'stop_gate: []\n']) {
    const read = resolveStopGate({ user: null, repo: file(text) });
    assert.equal(read.ok, false, text);
    assert.match(read.ok ? '' : read.error, /weftwork\.yaml: stop_gate must be off, full or a mapping with fast:/, text);
  }
});
