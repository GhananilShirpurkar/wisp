import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, shouldRunVision, pruneSlidingWindow, status } from '../dist/engine.js';
import { defaults, normalizeSettings } from '../dist/shared.js';

const sampleVision = {
  app: 'Editor',
  activity: 'coding',
  detail: 'editing tests',
  notable: null,
  notable_kind: null,
};

const makeObs = (at, key = 'editor', vision = sampleVision) => ({
  at,
  key,
  app: 'Editor',
  title: 'test.ts',
  vision,
});

test('shouldRunVision returns false before visionEveryMs cooldown and true at exact boundary', () => {
  const settings = normalizeSettings({ visionEveryMs: 10_000 });
  const state = {
    ...initialState(),
    observations: [makeObs(1_000, 'editor')],
    lastVisionAt: 1_000,
  };

  assert.equal(shouldRunVision(state, 'editor', 10_999, settings), false);
  assert.equal(shouldRunVision(state, 'editor', 11_000, settings), true);
});

test('shouldRunVision triggers immediately when active window key changes', () => {
  const settings = normalizeSettings({ visionEveryMs: 45_000 });
  const state = {
    ...initialState(),
    observations: [makeObs(1_000, 'editor')],
    lastVisionAt: 1_000,
  };

  assert.equal(shouldRunVision(state, 'terminal', 1_500, settings), true);
});

test('shouldRunVision triggers when observations were pruned outside sliding window even within cooldown', () => {
  const settings = normalizeSettings({ visionEveryMs: 45_000, memoryMs: 5_000 });
  const state = {
    ...initialState(),
    observations: pruneSlidingWindow([makeObs(1_000, 'editor')], 10_000, settings),
    lastVisionAt: 1_000,
  };

  assert.equal(state.observations.length, 0);
  assert.equal(shouldRunVision(state, 'editor', 10_000, settings), true);
});

test('pruneSlidingWindow returns empty array for empty observations', () => {
  assert.deepEqual(pruneSlidingWindow([], 100_000), []);
});

test('pruneSlidingWindow retains exact cutoff boundary and evicts older observations', () => {
  const observations = [makeObs(999), makeObs(1_000), makeObs(2_500)];
  const kept = pruneSlidingWindow(observations, 1_801_000);

  assert.deepEqual(
    kept.map((o) => o.at),
    [1_000, 2_500],
  );
});

test('pruneSlidingWindow evicts all expired entries using custom settings.memoryMs', () => {
  const settings = normalizeSettings({ memoryMs: 5_000 });
  const observations = [makeObs(1_000), makeObs(4_999)];

  assert.deepEqual(pruneSlidingWindow(observations, 10_000, settings), []);
});

test('status serializes initial empty state with null timestamp bounds', () => {
  const report = status(initialState());

  assert.deepEqual(report, {
    generation: 1,
    observationCount: 0,
    oldestAt: null,
    newestAt: null,
    lastDecision: null,
    lastError: null,
    pendingAsks: 0,
  });
});

test('status serializes populated state with oldestAt, newestAt, pendingAsks, and JSON round-trip', () => {
  const state = {
    generation: 3,
    observations: [makeObs(1_000), makeObs(5_000), makeObs(9_000)],
    lastVisionAt: 9_000,
    lastInterruptedAt: 5_000,
    lastDecision: { kind: 'help', message: 'Check logs' },
    lastError: 'Temporary failure',
    pending: ['First question', 'Second question'],
  };

  const report = JSON.parse(JSON.stringify(status(state)));

  assert.deepEqual(report, {
    generation: 3,
    observationCount: 3,
    oldestAt: 1_000,
    newestAt: 9_000,
    lastDecision: { kind: 'help', message: 'Check logs' },
    lastError: 'Temporary failure',
    pendingAsks: 2,
  });
});

test('normalizeSettings returns defaults for empty or omitted input without mutating defaults', () => {
  const fromUndefined = normalizeSettings();
  const fromEmpty = normalizeSettings({});

  assert.deepEqual(fromUndefined, defaults);
  assert.deepEqual(fromEmpty, defaults);
  assert.notEqual(fromUndefined, defaults);
});

test('normalizeSettings merges partial overrides and validates boundary values', () => {
  const merged = normalizeSettings({ tickMs: 1_000, hauntUntilHour: 0 });
  assert.equal(merged.tickMs, 1_000);
  assert.equal(merged.hauntUntilHour, 0);
  assert.equal(merged.visionEveryMs, defaults.visionEveryMs);
  assert.equal(merged.memoryMs, defaults.memoryMs);

  assert.equal(normalizeSettings({ hauntUntilHour: 24 }).hauntUntilHour, 24);
  assert.throws(() => normalizeSettings({ hauntUntilHour: -1 }));
  assert.throws(() => normalizeSettings({ memoryMs: Infinity }));
});
