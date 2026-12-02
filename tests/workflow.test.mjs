import test from 'node:test';
import assert from 'node:assert/strict';
import { CancelledFailure } from '@temporalio/workflow';
import { glanceLoop } from '../dist/workflows.js';
import { initialState } from '../dist/engine.js';

async function runWithActivator(onScheduleActivity, input = {}) {
  const signalHandlers = new Map();
  const queryHandlers = new Map();
  let completedPasses = 0;
  const prev = globalThis.__TEMPORAL_ACTIVATOR__;
  globalThis.__TEMPORAL_ACTIVATOR__ = {
    info: {
      get continueAsNewSuggested() {
        completedPasses++;
        if (completedPasses >= 1) throw new CancelledFailure('stop');
        return false;
      },
    },
    signalHandlers,
    queryHandlers,
    nextSeqs: { activity: 1, condition: 1 },
    bindCurrentRandom: (fn) => fn,
    interceptors: {
      outbound: [
        {
          scheduleActivity: async (req) =>
            onScheduleActivity(req, { signalHandlers, queryHandlers }),
        },
      ],
    },
    dispatchBufferedSignals() {},
  };
  try {
    await assert.rejects(
      () => glanceLoop(input),
      (err) => err instanceof CancelledFailure,
    );
  } finally {
    globalThis.__TEMPORAL_ACTIVATOR__ = prev;
  }
  return { signalHandlers, queryHandlers };
}

test('askSignal queues up to 20 prompts and drops messages beyond the cap', async () => {
  let pendingAsks = -1;
  await runWithActivator(async (req, { signalHandlers, queryHandlers }) => {
    if (req.activityType === 'readActiveWindow') {
      const ask = signalHandlers.get('askGhost')?.handler;
      const getStatus = queryHandlers.get('status')?.handler;
      assert.equal(typeof ask, 'function');
      assert.equal(typeof getStatus, 'function');
      for (let i = 1; i <= 25; i++) ask(`question-${i}`);
      pendingAsks = getStatus().pendingAsks;
    }
    throw new CancelledFailure('stop');
  });

  assert.equal(pendingAsks, 20);
});

test('askSignal defaults omitted prompt to empty string and truncates prompts to 2000 chars', async () => {
  const promptsSeen = [];
  const state = initialState();
  await runWithActivator(
    async (req, { signalHandlers }) => {
      if (req.activityType === 'readActiveWindow') {
        const ask = signalHandlers.get('askGhost')?.handler;
        ask();
        ask('x'.repeat(2500));
        return { app: 'Editor', title: 'main.ts' };
      }
      if (req.activityType === 'observe') {
        return {
          app: 'Editor',
          activity: 'coding',
          detail: 'test',
          notable: null,
          notable_kind: null,
        };
      }
      if (req.activityType === 'localHour') return 12;
      if (req.activityType === 'decide') {
        promptsSeen.push(req.args[4]);
        return { kind: 'help', message: 'Answer' };
      }
      if (req.activityType === 'showInterruption') return undefined;
      throw new CancelledFailure('stop');
    },
    { state },
  );

  assert.deepEqual(state.pending, ['x'.repeat(2000)]);
  assert.equal(promptsSeen[0], '');
});

test('glanceLoop prioritizes pending asks over vision cooldown and shifts prompt after delivery', async () => {
  const now = Date.now();
  const state = {
    ...initialState(),
    observations: [
      {
        at: now,
        key: JSON.stringify(['Editor', 'main.ts']),
        app: 'Editor',
        title: 'main.ts',
        vision: {
          app: 'Editor',
          activity: 'coding',
          detail: 'test',
          notable: null,
          notable_kind: null,
        },
      },
    ],
    lastVisionAt: now,
    lastInterruptedAt: now,
  };
  let observeCalls = 0;
  let forcedDelivery = false;

  await runWithActivator(
    async (req, { signalHandlers }) => {
      if (req.activityType === 'readActiveWindow') {
        signalHandlers.get('askGhost')?.handler('Why is this failing?');
        return { app: 'Editor', title: 'main.ts' };
      }
      if (req.activityType === 'observe') {
        observeCalls++;
        return state.observations[0].vision;
      }
      if (req.activityType === 'localHour') return 12;
      if (req.activityType === 'decide') {
        assert.equal(req.args[4], 'Why is this failing?');
        return { kind: 'help', message: 'Check the input.' };
      }
      if (req.activityType === 'showInterruption' && req.args[0]?.type === 'message') {
        forcedDelivery = req.args[0].force;
      }
      return undefined;
    },
    { state, settings: { visionEveryMs: 60_000, interruptionGapMs: 180_000 } },
  );

  assert.equal(observeCalls, 1);
  assert.equal(forcedDelivery, true);
  assert.equal(state.pending.length, 0);
});
