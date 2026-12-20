import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFrame, drawMeter } from '../app/microphone-visualizer.ts';

function fakeContext() {
  const calls = { strokes: 0, maxShadow: 0, minY: Infinity, maxY: -Infinity, clears: 0 };
  const context = {
    clearRect: () => { calls.clears += 1; },
    beginPath: () => undefined,
    moveTo: (_x: number, y: number) => {
      calls.minY = Math.min(calls.minY, y);
      calls.maxY = Math.max(calls.maxY, y);
    },
    lineTo: (_x: number, y: number) => {
      calls.minY = Math.min(calls.minY, y);
      calls.maxY = Math.max(calls.maxY, y);
    },
    stroke: () => {
      calls.strokes += 1;
      calls.maxShadow = Math.max(calls.maxShadow, context.shadowBlur);
    },
    strokeStyle: '',
    lineWidth: 0,
    shadowColor: '',
    shadowBlur: 0,
  } as unknown as CanvasRenderingContext2D;
  return { context, calls };
}

test('loud wave has larger amplitude and glow than a quiet wave', () => {
  const quietHistory = appendFrame(appendFrame([], Float32Array.of(0.005)), Float32Array.of(-0.005));
  const loudHistory = appendFrame(appendFrame([], Float32Array.of(0.4)), Float32Array.of(-0.4));
  const quiet = fakeContext();
  const loud = fakeContext();
  drawMeter(quiet.context, 240, 60, quietHistory, quietHistory[0].level);
  drawMeter(loud.context, 240, 60, loudHistory, loudHistory[0].level);
  assert.ok(loud.calls.maxY - loud.calls.minY > quiet.calls.maxY - quiet.calls.minY);
  assert.ok(loud.calls.maxShadow > quiet.calls.maxShadow);
});

test('silence has no glow and only a baseline', () => {
  const history = appendFrame([], new Float32Array(96));
  const { context, calls } = fakeContext();
  drawMeter(context, 240, 60, history, 0);
  assert.equal(calls.maxShadow, 0);
  assert.equal(calls.minY, 30);
  assert.equal(calls.maxY, 30);
});

test('current wave and three fading trail strokes are rendered', () => {
  const history: Parameters<typeof drawMeter>[2] = [];
  for (let index = 0; index < 5; index += 1) appendFrame(history, new Float32Array(96).fill(index / 10));
  const { context, calls } = fakeContext();
  drawMeter(context, 240, 60, history, 0.5);
  assert.equal(calls.strokes, 4);
});
