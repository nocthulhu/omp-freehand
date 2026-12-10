import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';

import { createNativeAdapter } from '../src/native.ts';

function fakeHost({ values = {} } = {}) {
  const overrides = new Map(Object.entries(values));
  const calls = [];
  const handle = id => ({
    id,
    override(_settings, value) {
      calls.push([id, value]);
      if (value === undefined) overrides.delete(id);
      else overrides.set(id, value);
    },
    get() {
      return overrides.get(id);
    },
    provenance() {
      return overrides.has(id) ? 'runtime' : 'global';
    },
  });
  const handles = {
    findScopedSettings: () => ({ getProvenance: () => undefined }),
    compactionThresholdPercent: handle('compaction.thresholdPercent'),
    compactionIdleEnabled: handle('compaction.idleEnabled'),
    compactionThresholdTokens: handle('compaction.thresholdTokens'),
    compactionModelThresholdsEnabled: handle('compaction.modelThresholdsEnabled'),
    compactionModelThresholds: handle('compaction.modelThresholds'),
    skillful: handle('skillful'),
    todoReminders: handle('todo.reminders'),
    systemPromptTemplates: handle('systemPromptTemplates'),
  };
  return { calls, handles, get: id => overrides.get(id) };
}

const ctx = { cwd: '/tmp/fh-native', sessionManager: { getSessionId: () => 'session-1' } };
const state = (patch = {}) => ({
  profile: 'context',
  compactionMode: 'native',
  compactionReserve: 95,
  skillMode: 'full',
  reminders: 'native',
  ...patch,
});

test('last-resort maps to thresholdPercent, idle off, and neutralizes outranking limits', async () => {
  const host = fakeHost({
    values: { 'compaction.thresholdTokens': 250000, 'compaction.modelThresholds': { 'test/*': 80 } },
  });
  host.handles.compactionModelThresholdsEnabled.get = () => true;
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(
    ctx,
    state({ compactionMode: 'last-resort', compactionReserve: 90, skillMode: 'off', reminders: 'off' }),
  );
  assert.equal(report.available, true);
  assert.equal(host.get('compaction.thresholdPercent'), 90);
  assert.equal(host.get('compaction.idleEnabled'), false);
  assert.equal(host.get('compaction.thresholdTokens'), -1);
  assert.equal(host.get('compaction.modelThresholdsEnabled'), false);
  assert.equal(host.get('skillful'), false);
  assert.equal(host.get('todo.reminders'), false);
});

test('native mode applies no overrides and clears ones already set', async () => {
  const host = fakeHost();
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: 'last-resort', skillMode: 'off', reminders: 'off' }));
  assert.equal(host.get('compaction.idleEnabled'), false);
  const report = await adapter.sync(ctx, state());
  assert.deepEqual(
    [...report.cleared].sort(),
    ['compaction.idleEnabled', 'compaction.thresholdPercent', 'skillful', 'todo.reminders'].sort(),
  );
  assert.equal(host.get('compaction.idleEnabled'), undefined);
  assert.equal(host.get('skillful'), undefined);
});

test('a prior runtime override is restored on clear; a lower layer is revealed', async () => {
  const host = fakeHost({ values: { 'compaction.thresholdPercent': 42 } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: 'last-resort', compactionReserve: 90 }));
  assert.equal(host.get('compaction.thresholdPercent'), 90);
  const cleared = await adapter.clear(ctx);
  assert(cleared.includes('compaction.thresholdPercent'));
  assert.equal(host.get('compaction.thresholdPercent'), 42);
  // idleEnabled had no prior runtime override: clearing removes the runtime layer.
  assert.equal(host.get('compaction.idleEnabled'), undefined);
});

test('profile off clears everything; repeated sync updates without recapturing prior values', async () => {
  const host = fakeHost({ values: { 'compaction.thresholdPercent': 42 } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: 'last-resort', compactionReserve: 90 }));
  await adapter.sync(ctx, state({ compactionMode: 'last-resort', compactionReserve: 80 }));
  assert.equal(host.get('compaction.thresholdPercent'), 80);
  await adapter.sync(ctx, state());
  assert.equal(host.get('compaction.thresholdPercent'), 42);
  await adapter.sync(ctx, state({ compactionMode: 'last-resort', compactionReserve: 70 }));
  await adapter.sync(ctx, state({ profile: 'off' }));
  assert.equal(host.get('compaction.thresholdPercent'), 42);
});

test('missing host modules fail closed without throwing', async () => {
  const adapter = createNativeAdapter({
    loadHost: async () => {
      throw new Error('no host');
    },
  });
  const report = await adapter.sync(ctx, state({ compactionMode: 'last-resort' }));
  assert.equal(report.available, false);
  assert.match(report.reason, /no host/);
  assert.deepEqual(report.applied, []);
  assert.deepEqual(await adapter.clear(ctx), []);
});

test('prompt template merges the current record, follows the model, and restores it', async () => {
  const host = fakeHost({
    values: {
      systemPromptTemplates: {
        'provider/model': 'C:/templates/user-model.md',
        'existing/model': 'C:/templates/user-existing.md',
      },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(
    ctx,
    state({ promptTemplate: { pattern: 'provider/model', path: 'C:/templates/freehand.md' } }),
  );
  assert(report.applied.includes('systemPromptTemplates'));
  assert.deepEqual(host.get('systemPromptTemplates'), {
    'provider/model': 'C:/templates/freehand.md',
    'existing/model': 'C:/templates/user-existing.md',
  });
  await adapter.sync(
    ctx,
    state({ promptTemplate: { pattern: 'provider/other', path: 'C:/templates/freehand.md' } }),
  );
  assert.deepEqual(host.get('systemPromptTemplates'), {
    'provider/model': 'C:/templates/user-model.md',
    'existing/model': 'C:/templates/user-existing.md',
    'provider/other': 'C:/templates/freehand.md',
  });
  const cleared = await adapter.clear(ctx);
  assert(cleared.includes('systemPromptTemplates'));
  assert.deepEqual(host.get('systemPromptTemplates'), {
    'provider/model': 'C:/templates/user-model.md',
    'existing/model': 'C:/templates/user-existing.md',
  });
});

test('clearing the prompt template through sync restores the prior record', async () => {
  const host = fakeHost({ values: { systemPromptTemplates: { 'existing/model': 'C:/templates/user.md' } } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ promptTemplate: { pattern: 'provider/model', path: 'C:/templates/freehand.md' } }));
  const report = await adapter.sync(ctx, state());
  assert(report.cleared.includes('systemPromptTemplates'));
  assert.deepEqual(host.get('systemPromptTemplates'), { 'existing/model': 'C:/templates/user.md' });
});

test('transcript resolution uses the artifacts local root and falls back to temp without one', async () => {
  const host = fakeHost();
  host.handles.resolveLocalRoot = ({ getArtifactsDir }) => `${getArtifactsDir()}/local`;
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const root = '/artifacts/session/local';
  const native = await adapter.resolveTranscript(
    {
      cwd: '/tmp',
      sessionManager: { getArtifactsDir: () => '/artifacts/session', getSessionId: () => 's' },
    },
    's',
  );
  assert.deepEqual(native, {
    path: path.join(root, 'freehand-transcript.json'),
    location: 'native',
    address: 'local://freehand-transcript.json',
    root,
  });
  const temp = await adapter.resolveTranscript({ cwd: '/tmp', sessionManager: { getSessionId: () => 's' } }, 's');
  assert.equal(temp.location, 'temp');
  assert.match(temp.path, /omp-freehand/);
});
