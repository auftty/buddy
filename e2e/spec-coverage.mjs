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

export function checkCoverageSources(specTexts, e2eText) {
  const e2eIds = idsFrom(e2eText);
  const specSet = new Set(specTexts.flatMap(idsFrom));
  const e2eSet = new Set(e2eIds);
  const errors = [];

  for (const specText of specTexts) {
    for (const id of duplicates(idsFrom(specText))) errors.push(`duplicate scenario ID in spec: ${id}`);
  }
  for (const id of duplicates(e2eIds)) errors.push(`duplicate scenario ID in E2E annotations: ${id}`);
  for (const id of specSet) {
    if (!e2eSet.has(id)) errors.push(`missing E2E coverage for scenario: ${id}`);
  }
  for (const id of e2eIds) {
    if (!specSet.has(id)) errors.push(`unknown scenario ID in E2E annotations: ${id}`);
  }
  return errors;
}

export function checkCoverage(specText, e2eText) {
  return checkCoverageSources([specText], e2eText);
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

export async function coverageSpecs(root = projectRoot) {
  const paths = [];
  for await (const path of glob(['openspec/specs/**/spec.md', 'openspec/changes/*/specs/**/spec.md'], {
    cwd: root, exclude: ['openspec/changes/archive/**'],
  })) paths.push(join(root, path));
  if (!paths.length) throw new Error('No main or active specifications found.');
  return paths.sort();
}

export async function run(specPaths, e2ePath = defaultE2ePath) {
  const sources = specPaths?.length ? specPaths.map((path) => resolve(path)) : await coverageSpecs();
  const specTexts = await Promise.all(sources.map((path) => readFile(path, 'utf8')));
  const files = await collectE2eFiles(e2ePath);
  const e2eText = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n');
  const errors = checkCoverageSources(specTexts, e2eText);
  if (errors.length) {
    throw new Error(['Specification coverage check failed:', ...errors].join('\n'));
  }
  return { specPaths: sources, e2eFiles: files.map((file) => relative(process.cwd(), file)) };
}

function options(args, name) {
  return args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : [])).filter(Boolean);
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const specPaths = options(args, '--spec');
  const e2ePath = option(args, '--e2e', defaultE2ePath);
  if ((args.includes('--spec') && specPaths.length === 0) || !e2ePath) throw new Error('Usage: node e2e/spec-coverage.mjs [--spec PATH]... [--e2e PATH]');
  run(specPaths, e2ePath)
    .then(({ specPaths: sources, e2eFiles }) => console.log(`Specification coverage OK: ${sources.join(', ')} (${e2eFiles.length} E2E files)`))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
