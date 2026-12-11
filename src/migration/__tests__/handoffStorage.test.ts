import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { accessHandoff } from '../handoffStorage';
import { openScopedProject, phaseFiles } from '../projectStorage';

let root: string;
let directory: string;
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'documentdb-handoff-'));
    directory = (await openScopedProject(root, root)).directory;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('persists large findings directly while returning a small receipt and paginated reads', async () => {
    const content = 'Detailed synthetic evidence.\n'.repeat(700);
    const saved = await accessHandoff(directory, { phase: 'discovery', action: 'save', id: 'discovery-orders',
        content, expectedRevision: null });
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(1024);
    expect(saved).not.toHaveProperty('content');
    expect(await readFile(path.join(directory, 'discovery', 'handoff-discovery-orders.md'), 'utf8')).toBe(content);
    expect(await phaseFiles(directory, 'discovery')).toContain(path.join(directory, 'discovery', 'handoff-discovery-orders.md'));
    const first = await accessHandoff(directory, { phase: 'discovery', action: 'read', id: 'discovery-orders' });
    expect(first).toMatchObject({ content: content.slice(0, 2000), nextOffset: 2000 });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(4096);
    const second = await accessHandoff(directory, { phase: 'discovery', action: 'read', id: 'discovery-orders', offset: 2000 });
    expect(second).toHaveProperty('content', content.slice(2000, 4000));
});

test('lists bounded fragment IDs and prevents overwriting findings without the current revision', async () => {
    for (const id of ['orders', 'payments']) {
        await accessHandoff(directory, { phase: 'assessment', action: 'save', id, content: id, expectedRevision: null });
    }
    expect(await accessHandoff(directory, { phase: 'assessment', action: 'list', limit: 1 })).toEqual({
        ids: ['orders'], total: 2, nextOffset: 1
    });
    await expect(accessHandoff(directory, { phase: 'assessment', action: 'save', id: 'orders',
        content: 'replacement', expectedRevision: null })).rejects.toThrow('revision conflict');
    const read = await accessHandoff(directory, { phase: 'assessment', action: 'read', id: 'orders' });
    expect('revision' in read).toBe(true);
    if (!('revision' in read)) { throw new Error('Missing revision'); }
    await accessHandoff(directory, { phase: 'assessment', action: 'save', id: 'orders',
        content: 'replacement', expectedRevision: read.revision });
    expect(await accessHandoff(directory, { phase: 'assessment', action: 'read', id: 'orders' })).toHaveProperty('content', 'replacement');
});

test('rejects unsafe IDs, oversized writes and unbounded reads without losing saved evidence', async () => {
    await expect(accessHandoff(directory, { phase: 'discovery', action: 'save', id: '..\\outside',
        content: 'unsafe', expectedRevision: null })).rejects.toThrow('handoff ID');
    await expect(accessHandoff(directory, { phase: 'discovery', action: 'save', id: 'oversized',
        content: 'x'.repeat(24 * 1024 + 1), expectedRevision: null })).rejects.toThrow('24 KiB');
    await expect(accessHandoff(directory, { phase: 'discovery', action: 'read', id: 'missing' })).rejects.toThrow('not found');
    await accessHandoff(directory, { phase: 'discovery', action: 'save', id: 'safe', content: 'evidence', expectedRevision: null });
    await expect(accessHandoff(directory, { phase: 'discovery', action: 'read', id: 'safe', limit: 4001 })).rejects.toThrow('1-4000');
    expect(await accessHandoff(directory, { phase: 'assessment', action: 'list' })).toEqual({ total: 0, ids: [], nextOffset: null });
});
