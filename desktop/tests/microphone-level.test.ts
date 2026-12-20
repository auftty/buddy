import assert from 'node:assert/strict';
import test from 'node:test';
import { audioLevel, rms } from '../app/microphone-level.ts';

test('digital silence has zero RMS and level', () => {
  const samples = new Float32Array(128);
  assert.equal(rms(samples), 0);
  assert.equal(audioLevel(samples), 0);
});

test('louder samples produce a higher level on the shared scale', () => {
  const whisper = new Float32Array(128).fill(0.01);
  const loud = new Float32Array(128).fill(0.25);
  assert.ok(rms(loud) > rms(whisper));
  assert.ok(audioLevel(loud) > audioLevel(whisper));
});

test('level stays bounded for quiet and clipped signals', () => {
  assert.equal(audioLevel(new Float32Array(128).fill(0.00001)), 0);
  assert.equal(audioLevel(new Float32Array(128).fill(1)), 1);
  assert.equal(audioLevel(new Float32Array(128).fill(-1)), 1);
});
