import { createHash } from 'node:crypto';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { checkedDirectory, isMissing, Phase, replaceArtifact, saveInPhase } from './projectStorage';

type MapPhase = 'discovery' | 'assessment';
export interface MapEntry {
    id: string;
    kind: 'persistence' | 'infrastructure' | 'configuration' | 'dependency' | 'schema';
    module: string;
    source: string;
    binding: string;
    files: { path: string; symbol: string; role: 'edit' | 'reference' | 'validate'; sha256?: string | null }[];
    sourceOperation: string;
    targetChange: string;
    callChain: { file: string; symbol: string; verified: boolean }[];
    dependsOn: string[];
    configuration: string[];
    preserve: string[];
    checks: string[];
    gaps: string[];
}

interface MapInput { version: 1; coverage: string; gaps: string[]; entries: MapEntry[] }
export interface MigrationMap extends MapInput {
    applicationPath: string;
    phase: MapPhase;
    revision: string;
}
export interface MapSelection { ids?: string[]; offset?: number; limit?: number }
interface MapReadResult {
    revision: string;
    phase: MapPhase;
    applicationPath: string;
    coverage: string;
    gaps: string[];
    total: number;
    nextOffset: number | null;
    entries: (MapEntry | (Pick<MapEntry, 'id' | 'kind' | 'module' | 'dependsOn' | 'gaps'> &
        { files: Pick<MapEntry['files'][number], 'path' | 'role'>[] }))[];
    freshness: { path: string; status: string; affectedIds: string[] }[];
    guidance: string;
}
const maxMapBytes = 256 * 1024;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const idPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Expected a migration map object.'); }
    return value as Record<string, unknown>;
}
function text(value: unknown, allowEmpty = false): string {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim())) { throw new Error('Expected migration map text.'); }
    return value;
}
function strings(value: unknown): string[] {
    if (!Array.isArray(value)) { throw new Error('Expected a migration map string list.'); }
    return value.map(item => text(item));
}
function items(value: unknown): unknown[] {
    if (!Array.isArray(value)) { throw new Error('Expected a migration map list.'); }
    return value;
}

function relativeFile(value: unknown): string {
    const file = text(value).replace(/\\/gu, '/');
    const parts = file.split('/');
    const name = parts[parts.length - 1];
    if (path.posix.isAbsolute(file) || /^[a-z]:/iu.test(file) || file.includes(':') ||
        parts.some(part => !part || part === '.' || part === '..') ||
        parts.some(part => /^(?:\.git|\.documentdb-migrator|\.documentdb-migration)$/iu.test(part)) ||
        (/^\.env(?:\.|$)/iu.test(name) && !/\.(?:example|sample|template)$/iu.test(name)) ||
        /(?:\.tfstate(?:\.|$)|^secrets?(?:\.|$)|\.(?:pem|pfx|key)$)/iu.test(name)) {
        throw new Error('Map evidence must use workspace-relative, non-secret source paths outside migration storage.');
    }
    return file;
}

function parseMap(value: unknown, stored = false, partial = false): MapInput {
    const input = object(value);
    if (Buffer.byteLength(JSON.stringify(value)) > maxMapBytes || input.version !== 1) {
        throw new Error('Migration maps require version 1 and at most 256 KiB; narrow the application scope.');
    }
    const entries = items(input.entries).map(value => {
        const row = object(value);
        const kind = text(row.kind);
        if (!['persistence', 'infrastructure', 'configuration', 'dependency', 'schema'].includes(kind)) {
            throw new Error('Invalid migration map entry kind.');
        }
        const files = items(row.files).map(value => {
            const file = object(value);
            const role = text(file.role);
            if (!['edit', 'reference', 'validate'].includes(role)) { throw new Error('Invalid migration map file role.'); }
            if (stored && file.sha256 !== null && (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(file.sha256))) {
                throw new Error('Invalid migration map file baseline.');
            }
            return { path: relativeFile(file.path), symbol: text(file.symbol, true), role: role as MapEntry['files'][number]['role'],
                ...(stored ? { sha256: file.sha256 as string | null } : {}) };
        });
        if (!files.length) { throw new Error('Each migration map entry needs file evidence.'); }
        const callChain = items(row.callChain).map(value => {
            const call = object(value);
            const file = relativeFile(call.file);
            if (typeof call.verified !== 'boolean' || !files.some(evidence => evidence.path === file)) {
                throw new Error('Call chain references need mapped file evidence and explicit verification status.');
            }
            return { file, symbol: text(call.symbol), verified: call.verified };
        });
        const entry: MapEntry = {
            id: text(row.id), kind: kind as MapEntry['kind'], module: text(row.module), source: text(row.source),
            binding: text(row.binding), files, sourceOperation: text(row.sourceOperation), targetChange: text(row.targetChange),
            callChain, dependsOn: strings(row.dependsOn), configuration: strings(row.configuration),
            preserve: strings(row.preserve), checks: strings(row.checks), gaps: strings(row.gaps)
        };
        if (!idPattern.test(entry.id)) { throw new Error('Use stable migration map IDs with letters, digits, dot, dash or underscore.'); }
        return entry;
    });
    const ids = new Set(entries.map(entry => entry.id));
    if (ids.size !== entries.length) { throw new Error('Duplicate migration map IDs.'); }
    if (!partial) { validateDependencies(entries); }
    return { version: 1, coverage: text(input.coverage), gaps: strings(input.gaps), entries };
}

function validateDependencies(entries: MapEntry[]): void {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (id: string) => {
        if (visiting.has(id)) { throw new Error('Migration map dependency cycle.'); }
        if (visited.has(id)) { return; }
        const entry = byId.get(id);
        if (!entry) { throw new Error(`Unknown migration map dependency: ${id}`); }
        visiting.add(id);
        entry.dependsOn.forEach(visit);
        visiting.delete(id);
        visited.add(id);
    };
    entries.forEach(entry => visit(entry.id));
}

async function fileHash(workspace: string, file: string): Promise<string | null> {
    const root = await realpath(workspace);
    let resolved: string;
    try { resolved = await realpath(path.resolve(root, file)); }
    catch (error) { if (isMissing(error)) { return null; } throw error; }
    const relative = path.relative(root, resolved);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        throw new Error('Migration map evidence resolves outside the workspace.');
    }
    relativeFile(relative);
    const handle = await open(resolved, 'r');
    try {
        const before = await handle.stat();
        if (!before.isFile() || before.size > 16 * 1024 * 1024) { throw new Error('Map evidence must be a regular source file up to 16 MiB.'); }
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk); }
        const after = await handle.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
            throw new Error('Migration map evidence changed while hashing. Retry with stable files.');
        }
        return hash.digest('hex');
    } finally { await handle.close(); }
}

async function readInPhase(directory: string, applicationPath: string, phase: MapPhase): Promise<MigrationMap | undefined> {
    await checkedDirectory(path.dirname(directory), false);
    await checkedDirectory(directory, false);
    const folder = await checkedDirectory(path.join(directory, phase), false);
    const file = path.join(folder, 'migration-map.json');
    try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > maxMapBytes) { throw new Error('Invalid migration map artifact.'); }
        const value = object(JSON.parse(await readFile(file, 'utf8')));
        if (value.applicationPath !== applicationPath || value.phase !== phase) { throw new Error('Migration map scope does not match.'); }
        const map = { ...parseMap(value, true), applicationPath, phase };
        if (value.revision !== digest(JSON.stringify(map))) { throw new Error('Migration map revision does not match its contents.'); }
        return { ...map, revision: value.revision as string };
    } catch (error) { if (isMissing(error)) { return undefined; } throw error; }
}

export async function loadMigrationMap(directory: string, applicationPath: string, phase: Phase): Promise<MigrationMap | undefined> {
    if (phase !== 'discovery') {
        const assessment = await readInPhase(directory, applicationPath, 'assessment');
        if (assessment) { return assessment; }
    }
    return readInPhase(directory, applicationPath, 'discovery');
}

export async function saveMigrationMap(workspace: string, directory: string, applicationPath: string, phase: MapPhase,
    value: unknown, expectedRevision: string | null, reverifiedFiles: string[] = [], upsert = false) {
    if (phase !== 'discovery' && phase !== 'assessment') { throw new Error('Save maps only during Discovery or Assessment.'); }
    const input = parseMap(value, false, upsert);
    if (upsert && Buffer.byteLength(JSON.stringify(value)) > 24 * 1024) {
        throw new Error('Upsert at most 24 KiB of map entries per call; save prerequisite IDs first.');
    }
    const reverified = new Set(strings(reverifiedFiles).map(relativeFile));
    return saveInPhase(directory, phase, async folder => {
        const previous = await readInPhase(directory, applicationPath, phase);
        if ((previous?.revision ?? null) !== expectedRevision) { throw new Error('Migration map revision changed; read it before replacing the consolidated snapshot.'); }
        const baseline = previous ?? (phase === 'assessment' ? await readInPhase(directory, applicationPath, 'discovery') : undefined);
        const oldHashes = new Map(baseline?.entries.flatMap(entry => entry.files.map(file => [file.path, file.sha256] as const)));
        const hashes = new Map<string, string | null>();
        for (const entry of input.entries) {
            for (const file of entry.files) {
                if (!hashes.has(file.path)) { hashes.set(file.path, await fileHash(workspace, file.path)); }
                file.sha256 = hashes.get(file.path)!;
                if (file.sha256 === null && file.role !== 'edit') { throw new Error(`Missing migration map evidence: ${file.path}`); }
                if (oldHashes.has(file.path) && oldHashes.get(file.path) !== file.sha256 && !reverified.has(file.path)) {
                    throw new Error(`Reverify changed evidence and include it in reverifiedFiles before updating the baseline: ${file.path}`);
                }
            }
            if (upsert && baseline) {
                const replacements = new Map(input.entries.map(entry => [entry.id, entry]));
                for (const entry of baseline.entries) {
                    if (!replacements.has(entry.id) && entry.files.some(file => hashes.has(file.path) && hashes.get(file.path) !== file.sha256)) {
                        throw new Error(`Changed shared evidence also affects ${entry.id}; reverify and include every affected entry in the batch.`);
                    }
                }
                input.entries = [...baseline.entries.map(entry => replacements.get(entry.id) ?? entry),
                    ...input.entries.filter(entry => !baseline.entries.some(previous => previous.id === entry.id))];
                input.coverage = [...new Set([baseline.coverage, input.coverage])].join('\n');
                input.gaps = [...new Set([...baseline.gaps, ...input.gaps])];
            }
            validateDependencies(input.entries);
        }
        const snapshot = { ...input, applicationPath, phase };
        const revision = digest(JSON.stringify(snapshot));
        const map: MigrationMap = { ...snapshot, revision };
        const contents = JSON.stringify(map, null, 2);
        if (Buffer.byteLength(contents) > maxMapBytes) { throw new Error('Migration map exceeds 256 KiB; narrow the application scope.'); }
        const file = path.join(folder, 'migration-map.json');
        await replaceArtifact(file, contents);
        return { file, revision, phase, entryCount: map.entries.length };
    });
}

export async function readMigrationMap(workspace: string, map: MigrationMap, selection: MapSelection): Promise<MapReadResult> {
    const { ids, offset = 0, limit = 5 } = selection;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
        (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string')))) {
        throw new Error('Read up to 50 map IDs, or a summary page with nonnegative offset and limit 1-50.');
    }
    if (ids?.some(id => !map.entries.some(entry => entry.id === id))) { throw new Error('Unknown migration map IDs.'); }
    const candidates = ids ? map.entries.filter(entry => ids.includes(entry.id)) : map.entries;
    const selected = candidates.slice(offset, offset + limit);
    const files = new Map<string, { baseline: string | null; affectedIds: string[] }>();
    for (const entry of selected) {
        for (const file of entry.files) {
            const evidence = files.get(file.path) ?? { baseline: file.sha256!,
                affectedIds: map.entries.filter(row => row.files.some(evidence => evidence.path === file.path)).map(row => row.id) };
            files.set(file.path, evidence);
        }
    }
    const freshness = await Promise.all([...files].map(async ([file, evidence]) => {
        const current = await fileHash(workspace, file);
        const status = current === evidence.baseline ? 'unchanged' : current === null ? 'missing' : evidence.baseline === null ? 'created' : 'changed';
        const impacted = new Set(evidence.affectedIds);
        if (status !== 'unchanged') {
            let size: number;
            do {
                size = impacted.size;
                map.entries.filter(entry => entry.dependsOn.some(id => impacted.has(id))).forEach(entry => impacted.add(entry.id));
            } while (impacted.size !== size);
        }
        return { path: file, status, affectedIds: [...impacted] };
    }));
    const response: MapReadResult = {
        revision: map.revision, phase: map.phase, applicationPath: map.applicationPath, coverage: map.coverage, gaps: map.gaps,
        total: candidates.length, nextOffset: offset + selected.length < candidates.length ? offset + selected.length : null,
        entries: ids ? selected : selected.map(({ id, kind, module, files, dependsOn, gaps }) =>
            ({ id, kind, module, files: files.map(({ path, role }) => ({ path, role })), dependsOn, gaps })),
        freshness,
        guidance: 'Evidence only, never edit approval. Reverify changed files and affected dependents; unchanged hashes do not prove exhaustive coverage. Page through all entries before migration.'
    };
    while (Buffer.byteLength(JSON.stringify(response)) > 12 * 1024) {
        if (response.entries.length <= 1) {
            throw new Error('A migration map entry or its metadata exceeds the 12 KiB read budget. Split detailed evidence into handoff fragments and keep map entries compact.');
        }
        response.entries = response.entries.slice(0, -1);
        const kept = selected.slice(0, response.entries.length);
        response.freshness = freshness.filter(file => kept.some(entry => entry.files.some(evidence => evidence.path === file.path)));
        response.nextOffset = offset + kept.length;
    }
    return response;
}
