import assert from 'node:assert/strict';
import test from 'node:test';
import { createMicrophoneAnalyser } from '../app/microphone-analyser.ts';

function fakeContext() {
  const state = { closes: 0, sourceDisconnects: 0, analyserDisconnects: 0 };
  const context = {
    createMediaStreamSource: () => ({
      connect: () => undefined,
      disconnect: () => { state.sourceDisconnects += 1; },
    }),
    createAnalyser: () => ({
      fftSize: 4,
      smoothingTimeConstant: 0,
      connect: () => undefined,
      disconnect: () => { state.analyserDisconnects += 1; },
      getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0.5),
    }),
    close: async () => { state.closes += 1; },
  } as unknown as AudioContext;
  return { context, state };
}

test('analyser cleanup is idempotent and late reads return silence', async () => {
  const { context, state } = fakeContext();
  const analyser = createMicrophoneAnalyser({} as MediaStream, context);
  assert.ok(analyser.read().level > 0);
  analyser.dispose();
  analyser.dispose();
  await Promise.resolve();
  assert.equal(state.closes, 1);
  assert.equal(state.sourceDisconnects, 1);
  assert.equal(state.analyserDisconnects, 1);
  assert.equal(analyser.read().level, 0);
  assert.equal(analyser.read().samples.length, 0);
});

test('a disposed analyser cannot affect its replacement', () => {
  const first = createMicrophoneAnalyser({} as MediaStream, fakeContext().context);
  const second = createMicrophoneAnalyser({} as MediaStream, fakeContext().context);
  first.dispose();
  assert.ok(second.read().level > 0);
  second.dispose();
});
