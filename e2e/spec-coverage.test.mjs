import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkCoverage, checkCoverageSources, coverageSpecs, resolveSpec } from './spec-coverage.mjs';

test('selects the active delta before archive and the main spec afterwards', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const delta = join(root, 'openspec/changes/new-feature/specs/nested/example/spec.md');
  const main = join(root, 'openspec/specs/nested/example/spec.md');
  const archive = join(root, 'openspec/changes/archive/date-new-feature/specs/nested/example/spec.md');
  for (const path of [archive, delta]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
  }
  assert.equal(await resolveSpec(root), delta);
  await rm(delta);
  await assert.rejects(resolveSpec(root), /No active or main specification/);
  await mkdir(dirname(main), { recursive: true });
  await writeFile(main, '');
  assert.equal(await resolveSpec(root), main);
  await writeFile(delta, '');
  await assert.rejects(resolveSpec(root), /Multiple specs/);
});

test('combines main and active delta scenarios for coverage', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, 'openspec/specs/example/spec.md');
  const delta = join(root, 'openspec/changes/new-feature/specs/example/spec.md');
  for (const path of [main, delta]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
  }
  assert.deepEqual(await coverageSpecs(root), [delta, main].sort());
  assert.deepEqual(checkCoverageSources(['[SD-001]', '[SD-001]\n[SD-002]'], 'test [SD-001] test [SD-002]'), []);
});

test('accepts complete scenario coverage', () => {
  assert.deepEqual(checkCoverage('## [SD-001]\n## [SD-002]', 'test [SD-001] test [SD-002]'), []);
});

test('reports missing and unknown IDs', () => {
  assert.deepEqual(checkCoverage('[SD-001]\n[SD-002]', 'test [SD-001] test [SD-999]'), [
    'missing E2E coverage for scenario: SD-002',
    'unknown scenario ID in E2E annotations: SD-999',
  ]);
});

test('reports duplicate IDs in the spec', () => {
  assert.deepEqual(checkCoverage('[SD-001]\n[SD-001]', 'test [SD-001]'), [
    'duplicate scenario ID in spec: SD-001',
  ]);
});

test('reports duplicate IDs in E2E annotations', () => {
  assert.deepEqual(checkCoverage('[SD-001]', 'test [SD-001][SD-001]'), [
    'duplicate scenario ID in E2E annotations: SD-001',
  ]);
});
