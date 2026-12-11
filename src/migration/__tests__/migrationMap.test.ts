import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { loadMigrationMap, MapEntry, readMigrationMap, saveMigrationMap } from '../migrationMap';
import { openScopedProject, phaseFiles } from '../projectStorage';

let root: string;
let directory: string;
const entry = (id = 'orders-read'): MapEntry => ({
    id, kind: 'persistence', module: 'app', source: 'cassandra', binding: 'shop.orders',
    files: [{ path: 'app\\repository.ts', symbol: 'findOrder', role: 'edit' }],
    sourceOperation: 'Read by primary key', targetChange: 'Use the approved target identity filter.',
    callChain: [{ file: 'app\\repository.ts', symbol: 'findOrder', verified: true }],
    dependsOn: [], configuration: ['Reuse the client binding.'], preserve: ['Not-found behavior'],
    checks: ['Mock an existing and a missing order.'], gaps: []
});
const map = () => ({ version: 1, coverage: 'Repository traced; no other bindings found.', gaps: [], entries: [entry()] });

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'documentdb-map-'));
    await mkdir(path.join(root, 'app'));
    await writeFile(path.join(root, 'app', 'repository.ts'), 'original');
    directory = (await openScopedProject(root, path.join(root, 'app'))).directory;
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('persists a scoped baseline, normalizes paths and exposes the map as a phase artifact', async () => {
    const saved = await saveMigrationMap(root, directory, 'app', 'discovery', map(), null);
    expect(await phaseFiles(directory, 'discovery')).toContain(path.join(directory, 'discovery', 'migration-map.json'));
    const loaded = await loadMigrationMap(directory, 'app', 'assessment');
    expect(loaded).toMatchObject({ phase: 'discovery', revision: saved.revision, applicationPath: 'app' });
    expect(loaded?.entries[0].files[0]).toMatchObject({ path: 'app/repository.ts', sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    const result = await readMigrationMap(root, loaded!, { ids: ['orders-read'] });
    expect(result.entries[0]).toHaveProperty('sourceOperation', 'Read by primary key');
    expect(result.freshness).toEqual([{ path: 'app/repository.ts', status: 'unchanged', affectedIds: ['orders-read'] }]);
});

test('reports changed, missing and newly created files without changing the saved baseline', async () => {
    const input = map();
    input.entries[0].files.push({ path: 'app\\new.ts', symbol: 'bootstrap', role: 'edit' });
    await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    await writeFile(path.join(root, 'app', 'repository.ts'), 'changed');
    await writeFile(path.join(root, 'app', 'new.ts'), 'created');
    expect((await readMigrationMap(root, loaded, {})).freshness.map(file => file.status)).toEqual(['changed', 'created']);
    await rm(path.join(root, 'app', 'repository.ts'));
    expect((await readMigrationMap(root, loaded, {})).freshness[0].status).toBe('missing');
    expect((await loadMigrationMap(directory, 'app', 'migration'))?.revision).toBe(loaded.revision);
});

test('supports bounded summaries and exact ID reads with explicit missing-ID errors', async () => {
    const input = map();
    input.entries.push({ ...entry('orders-write'), dependsOn: ['orders-read'] });
    await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    const summary = await readMigrationMap(root, loaded, { offset: 1, limit: 1 });
    expect(summary.total).toBe(2);
    expect(summary.entries).toEqual([expect.objectContaining({ id: 'orders-write', dependsOn: ['orders-read'] })]);
    expect(summary.entries[0]).not.toHaveProperty('sourceOperation');
    await expect(readMigrationMap(root, loaded, { ids: ['unknown'] })).rejects.toThrow('Unknown migration map IDs');
    await expect(readMigrationMap(root, loaded, { limit: 51 })).rejects.toThrow('limit 1-50');
    await expect(readMigrationMap(root, loaded, { offset: -1 })).rejects.toThrow('nonnegative offset');
    await expect(readMigrationMap(root, loaded, { ids: Array(51).fill('orders-read') })).rejects.toThrow('up to 50');
});

test('tracks shared IaC outside the application without turning reference paths into edit scope', async () => {
    await mkdir(path.join(root, 'infra'));
    await writeFile(path.join(root, 'infra', 'main.bicep'), 'synthetic module');
    const input = map();
    input.entries.push({
        ...entry('cluster-module'), kind: 'infrastructure', module: 'infra', binding: 'cluster',
        files: [
            { path: 'infra/main.bicep', symbol: 'cluster', role: 'edit' },
            { path: 'app/repository.ts', symbol: 'findOrder', role: 'reference' },
            { path: 'app/new.test.ts', symbol: 'configuration', role: 'edit' }
        ],
        callChain: [], checks: ['Validate module outputs against application configuration.']
    });
    await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    const result = await readMigrationMap(root, loaded, { ids: ['cluster-module'] });
    expect(result.entries[0]).toMatchObject({
        kind: 'infrastructure', files: [
            { path: 'infra/main.bicep', role: 'edit', sha256: expect.any(String) },
            { path: 'app/repository.ts', role: 'reference', sha256: expect.any(String) },
            { path: 'app/new.test.ts', role: 'edit', sha256: null }
        ]
    });
});

test('rejects maps exceeding the persisted size limit without creating a partial artifact', async () => {
    await expect(saveMigrationMap(root, directory, 'app', 'assessment',
        { ...map(), coverage: 'x'.repeat(256 * 1024) }, null)).rejects.toThrow('at most 256 KiB');
    expect(await loadMigrationMap(directory, 'app', 'migration')).toBeUndefined();
});

test('upserts small batches without losing existing IDs or refreshing untouched stale evidence', async () => {
    const first = await saveMigrationMap(root, directory, 'app', 'discovery', map(), null, [], true);
    await writeFile(path.join(root, 'app', 'client.ts'), 'client');
    await writeFile(path.join(root, 'app', 'repository.ts'), 'changed after first batch');
    const batch = { ...map(), coverage: 'Client traced.', entries: [{
        ...entry('orders-write'), dependsOn: ['orders-read'], callChain: [],
        files: [{ path: 'app/client.ts', symbol: 'writeOrder', role: 'edit' as const }]
    }] };
    const second = await saveMigrationMap(root, directory, 'app', 'discovery', batch, first.revision, [], true);
    expect(second.entryCount).toBe(2);
    const loaded = (await loadMigrationMap(directory, 'app', 'discovery'))!;
    expect(loaded.entries.map(entry => entry.id)).toEqual(['orders-read', 'orders-write']);
    expect((await readMigrationMap(root, loaded, {})).freshness[0]).toMatchObject({
        path: 'app/repository.ts', status: 'changed'
    });
    await expect(saveMigrationMap(root, directory, 'app', 'discovery', batch, first.revision, [], true)).rejects.toThrow('revision changed');
    await saveMigrationMap(root, directory, 'app', 'assessment', batch, null, [], true);
    expect((await loadMigrationMap(directory, 'app', 'assessment'))!.entries).toHaveLength(2);
});

test('reduces full-entry reads to the byte budget and paginates requested IDs without losing findings', async () => {
    const input = map();
    input.entries = ['one', 'two', 'three'].map(id => ({ ...entry(id), targetChange: 'x'.repeat(6500) }));
    await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    const first = await readMigrationMap(root, loaded, { ids: ['one', 'two', 'three'] });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(12 * 1024);
    expect(first.entries).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    const second = await readMigrationMap(root, loaded, { ids: ['one', 'two', 'three'], offset: first.nextOffset! });
    expect(second.entries[0].id).toBe('two');
    expect(second.entries[0]).toHaveProperty('targetChange', 'x'.repeat(6500));
});

test('requires shared evidence to be reconciled across all referencing entries when upserting', async () => {
    const input = { ...map(), entries: [entry('one'), entry('two')] };
    const saved = await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    await writeFile(path.join(root, 'app', 'repository.ts'), 'shared evidence changed');
    await expect(saveMigrationMap(root, directory, 'app', 'assessment', { ...map(), entries: [entry('one')] },
        saved.revision, ['app/repository.ts'], true)).rejects.toThrow('also affects two');
    await saveMigrationMap(root, directory, 'app', 'assessment', input,
        saved.revision, ['app/repository.ts'], true);
    const loaded = (await loadMigrationMap(directory, 'app', 'assessment'))!;
    expect(loaded.entries[0].files[0].sha256).toBe(loaded.entries[1].files[0].sha256);
});

test('reuses Discovery until Assessment saves its own map and rejects lost updates', async () => {
    const first = await saveMigrationMap(root, directory, 'app', 'discovery', map(), null);
    await saveMigrationMap(root, directory, 'app', 'assessment', map(), null);
    const assessment = (await loadMigrationMap(directory, 'app', 'migration'))!;
    expect(assessment.phase).toBe('assessment');
    await expect(saveMigrationMap(root, directory, 'app', 'assessment', map(), first.revision)).rejects.toThrow('revision');
    await expect(saveMigrationMap(root, directory, 'app', 'assessment', map(), null)).rejects.toThrow('revision');
    await saveMigrationMap(root, directory, 'app', 'assessment', map(), assessment.revision);
    const stored = JSON.parse(await readFile(path.join(directory, 'assessment', 'migration-map.json'), 'utf8'));
    expect(stored.applicationPath).toBe('app');
    await expect(loadMigrationMap(directory, 'other', 'migration')).rejects.toThrow('scope');
});

test('requires explicit reverification before replacing a changed baseline, including across phases', async () => {
    const saved = await saveMigrationMap(root, directory, 'app', 'discovery', map(), null);
    await writeFile(path.join(root, 'app', 'repository.ts'), 'changed since Discovery');
    await expect(saveMigrationMap(root, directory, 'app', 'discovery', map(), saved.revision)).rejects.toThrow('reverifiedFiles');
    await expect(saveMigrationMap(root, directory, 'app', 'assessment', map(), null)).rejects.toThrow('reverifiedFiles');
    await saveMigrationMap(root, directory, 'app', 'assessment', map(), null, ['app\\repository.ts']);
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    expect((await readMigrationMap(root, loaded, {})).freshness[0].status).toBe('unchanged');
});

test('freshness identifies dependents outside the selected page', async () => {
    await writeFile(path.join(root, 'app', 'client.ts'), 'client');
    const input = map();
    input.entries.push({
        ...entry('orders-write'), dependsOn: ['orders-read'],
        files: [{ path: 'app/client.ts', symbol: 'writeOrder', role: 'edit' }], callChain: []
    });
    await saveMigrationMap(root, directory, 'app', 'assessment', input, null);
    await writeFile(path.join(root, 'app', 'repository.ts'), 'changed');
    const loaded = (await loadMigrationMap(directory, 'app', 'migration'))!;
    expect((await readMigrationMap(root, loaded, { limit: 1 })).freshness[0]).toMatchObject({
        status: 'changed', affectedIds: ['orders-read', 'orders-write']
    });
});

test('rejects evidence reached through a directory link outside the workspace', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'documentdb-map-outside-'));
    try {
        await writeFile(path.join(outside, 'repository.ts'), 'outside');
        await symlink(outside, path.join(root, 'app', 'linked'), 'junction');
        const input = map();
        input.entries[0].files.push({ path: 'app/linked/repository.ts', symbol: 'run', role: 'reference' });
        await expect(saveMigrationMap(root, directory, 'app', 'assessment', input, null)).rejects.toThrow('outside the workspace');
    } finally { await rm(outside, { recursive: true, force: true }); }
});

test.each([
    ['duplicate IDs', () => ({ ...map(), entries: [entry(), entry()] })],
    ['unknown dependency', () => ({ ...map(), entries: [{ ...entry(), dependsOn: ['unknown'] }] })],
    ['dependency cycle', () => ({ ...map(), entries: [{ ...entry(), dependsOn: ['orders-read'] }] })],
    ['path traversal', () => ({ ...map(), entries: [{ ...entry(), files: [{ path: '..\\outside.ts', role: 'edit', symbol: '' }] }] })],
    ['secret file', () => ({ ...map(), entries: [{ ...entry(), files: [{ path: '.env', role: 'reference', symbol: '' }] }] })],
    ['unmapped call chain', () => ({ ...map(), entries: [{ ...entry(), callChain: [{ file: 'other.ts', symbol: 'run', verified: true }] }] })],
    ['invalid version', () => ({ ...map(), version: 2 })]
])('rejects %s before persisting', async (_label, input) => {
    await expect(saveMigrationMap(root, directory, 'app', 'assessment', input(), null)).rejects.toThrow();
    expect(await loadMigrationMap(directory, 'app', 'migration')).toBeUndefined();
});
