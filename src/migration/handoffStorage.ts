import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isMissing, Phase, phaseFiles, replaceArtifact, saveInPhase } from './projectStorage';

export interface HandoffInput {
    action: 'save' | 'list' | 'read';
    phase: Phase;
    id?: string;
    content?: string;
    expectedRevision?: string | null;
    offset?: number;
    limit?: number;
}
const maxBytes = 24 * 1024;
const revisionOf = (content: string) => createHash('sha256').update(content).digest('hex');
const idPattern = /^[a-z0-9][a-z0-9-]{0,79}$/u;

export async function accessHandoff(directory: string, input: HandoffInput) {
    const { phase, action, id, offset = 0 } = input;
    if (!['discovery', 'assessment', 'migration'].includes(phase) || !['save', 'list', 'read'].includes(action) ||
        !Number.isInteger(offset) || offset < 0) {
        throw new Error('Provide a valid handoff phase, action and nonnegative offset.');
    }
    if (action === 'list') {
        const limit = input.limit ?? 10;
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) { throw new Error('List 1-20 handoffs per page.'); }
        const files = (await phaseFiles(directory, phase)).filter(file => /^handoff-[a-z0-9-]+\.md$/u.test(path.basename(file))).sort();
        return { total: files.length, ids: files.slice(offset, offset + limit).map(file => path.basename(file).slice(8, -3)),
            nextOffset: offset + limit < files.length ? offset + limit : null };
    }
    if (typeof id !== 'string' || !idPattern.test(id)) { throw new Error('Use a handoff ID of 1-80 lowercase letters, digits or dashes.'); }
    return saveInPhase(directory, phase, async folder => {
        const file = path.join(folder, `handoff-${id}.md`);
        let previous: string | undefined;
        try {
            const stat = await lstat(file);
            if (!stat.isFile() || stat.size > maxBytes) { throw new Error('Invalid handoff artifact; expected a regular file up to 24 KiB.'); }
            previous = await readFile(file, 'utf8');
        } catch (error) {
            if (!isMissing(error)) { throw error; }
        }
        if (action === 'save') {
            if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content) > maxBytes) {
                throw new Error('Save a non-empty handoff fragment up to 24 KiB. Split larger findings into stable IDs; never drop evidence.');
            }
            if ((previous === undefined ? null : revisionOf(previous)) !== input.expectedRevision) {
                throw new Error('Handoff revision conflict. Read the current fragment; use its revision, or null for a new ID.');
            }
            await replaceArtifact(file, input.content);
            return { saved: true, id, phase, file, revision: revisionOf(input.content), bytes: Buffer.byteLength(input.content) };
        }
        if (previous === undefined) { throw new Error(`Handoff not found: ${id}`); }
        const limit = input.limit ?? 2000;
        if (!Number.isInteger(limit) || limit < 1 || limit > 4000 || offset > previous.length) {
            throw new Error('Read 1-4000 characters per page with offset within the fragment.');
        }
        let end = Math.min(offset + limit, previous.length);
        if (end < previous.length && /[\uD800-\uDBFF]/u.test(previous[end - 1])) { end--; }
        if (end === offset && end < previous.length) { end = Math.min(end + 2, previous.length); }
        return { id, phase, revision: revisionOf(previous), content: previous.slice(offset, end), totalCharacters: previous.length,
            nextOffset: end < previous.length ? end : null };
    });
}
