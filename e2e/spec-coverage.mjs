#!/usr/bin/env node
import { glob, readdir, readFile } from 'node:fs/promises';
import { resolve, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const scenarioPattern = /\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\]/g;
export async function resolveSpec(root = projectRoot) {
  const candidates = [];
  for await (const path of glob(['openspec/specs/**/spec.md', 'openspec/changes/*/specs/**/spec.md'], {
    cwd: root, exclude: ['openspec/changes/archive/**'],
  })) candidates.push(join(root, path));
  if (candidates.length === 1) return candidates[0];
  throw new Error(candidates.length ? 'Multiple specs found; select one with --spec PATH.' : 'No active or main specification found.');
}
const defaultE2ePath = join(projectRoot, 'e2e');

function idsFrom(text) {
  return [...text.matchAll(scenarioPattern)].map((match) => match[1]);
}

function duplicates(ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([id]) => id);
}

export function checkCoverage(specText, e2eText) {
  const specIds = idsFrom(specText);
  const e2eIds = idsFrom(e2eText);
  const specSet = new Set(specIds);
  const e2eSet = new Set(e2eIds);
  const errors = [];

  for (const id of duplicates(specIds)) errors.push(`duplicate scenario ID in spec: ${id}`);
  for (const id of duplicates(e2eIds)) errors.push(`duplicate scenario ID in E2E annotations: ${id}`);
  for (const id of specIds) {
    if (!e2eSet.has(id)) errors.push(`missing E2E coverage for scenario: ${id}`);
  }
  for (const id of e2eIds) {
    if (!specSet.has(id)) errors.push(`unknown scenario ID in E2E annotations: ${id}`);
  }
  return errors;
}

async function collectE2eFiles(path) {
  const absolutePath = resolve(path);
  const entries = await readdir(absolutePath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryPath = join(absolutePath, entry.name);
    if (entry.isDirectory()) files.push(...await collectE2eFiles(entryPath));
    else if (/\.spec\.(?:[cm]js|ts)$/.test(entry.name)) files.push(entryPath);
  }
  return files;
}

export async function run(specPath, e2ePath = defaultE2ePath) {
  specPath ??= await resolveSpec();
  const specText = await readFile(resolve(specPath), 'utf8');
  const files = await collectE2eFiles(e2ePath);
  const e2eText = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n');
  const errors = checkCoverage(specText, e2eText);
  if (errors.length) {
    throw new Error(['Specification coverage check failed:', ...errors].join('\n'));
  }
  return { specPath: resolve(specPath), e2eFiles: files.map((file) => relative(process.cwd(), file)) };
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const specPath = option(process.argv.slice(2), '--spec', undefined);
  const e2ePath = option(process.argv.slice(2), '--e2e', defaultE2ePath);
  if ((process.argv.includes('--spec') && !specPath) || !e2ePath) throw new Error('Usage: node e2e/spec-coverage.mjs [--spec PATH] [--e2e PATH]');
  run(specPath, e2ePath)
    .then(({ specPath: source, e2eFiles }) => console.log(`Specification coverage OK: ${source} (${e2eFiles.length} E2E files)`))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
