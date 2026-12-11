import { createHash, randomUUID } from 'node:crypto';
import { appendFile, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { git } from './git';

export const projectRoot = '.documentdb-migrator';
export const phases = ['discovery', 'assessment', 'migration'] as const;
export type Phase = typeof phases[number];
export const completionReport: Record<Phase, 'discovery' | 'assessment' | 'validation'> = {
    discovery: 'discovery', assessment: 'assessment', migration: 'validation'
};
export interface ScopedProject {
    id: string;
    applicationPath: string;
    source: string;
    discoveredSources?: string[];
}

export function sourceBlockReason(project: ScopedProject, phase: Phase): string | undefined {
    return phase !== 'discovery' && project.discoveredSources?.length === 0
        ? 'No supported source found'
        : undefined;
}

export function isPhase(value: unknown): value is Phase {
    return phases.some(phase => phase === value);
}

export function isMissing(error: unknown): boolean {
    return hasErrorCode(error, 'ENOENT');
}

export function hasErrorCode(error: unknown, code: string | number): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

const pendingIgnores = new Map<string, Promise<void>>();

export async function ensureProjectIgnored(workspace: string): Promise<void> {
    let prefix: string;
    try { prefix = await git(workspace, 'rev-parse', '--show-prefix'); }
    catch (error) {
        if (hasErrorCode(error, 'ENOENT') || (hasErrorCode(error, 128) && typeof error === 'object' && error !== null &&
            'stderr' in error && typeof error.stderr === 'string' && error.stderr.includes('not a git repository'))) { return; }
        throw error;
    }
    const isIgnored = async () => {
        try {
            await git(workspace, 'check-ignore', '--no-index', '--', `${projectRoot}/`);
            return true;
        } catch (error) {
            if (hasErrorCode(error, 1)) { return false; }
            throw error;
        }
    };
    if (await isIgnored()) { return; }
    const exclude = await git(workspace, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
    const rule = `/${prefix.replace(/[\\*?[\]]/gu, '\\$&')}${projectRoot}/`;
    const pending = (pendingIgnores.get(exclude) ?? Promise.resolve()).then(async () => {
        if (await isIgnored()) { return; }
        await checkedDirectory(path.dirname(exclude));
        const contents = await artifactExists(exclude) ? await readFile(exclude) : Buffer.alloc(0);
        if (!contents.toString('utf8').split(/\r?\n/u).includes(rule)) {
            const newline = contents.includes('\r\n') ? '\r\n' : '\n';
            const separator = contents.length && contents[contents.length - 1] !== 10 ? newline : '';
            await appendFile(exclude, `${separator}${rule}${newline}`);
        }
        if (!await isIgnored()) {
            throw new Error(`Git still does not ignore ${projectRoot}/. Review conflicting ignore rules before starting the migration.`);
        }
    });
    const tail = pending.catch(() => undefined);
    pendingIgnores.set(exclude, tail);
    try { await pending; }
    finally { if (pendingIgnores.get(exclude) === tail) { pendingIgnores.delete(exclude); } }
}

export async function checkedDirectory(directory: string, create = true): Promise<string> {
    if (create) {
        try { await mkdir(directory); }
        catch (error) {
            if (!hasErrorCode(error, 'EEXIST')) { throw error; }
        }
    }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('Migration project directories must not be links.');
    }
    return directory;
}

function scopeId(relative: string): string {
    const label = (path.posix.basename(relative) || 'workspace').replace(/[^a-z0-9_-]/giu, '_').slice(0, 40);
    return `${label}-${createHash('sha256').update(relative).digest('hex')}`;
}

async function scopedLocation(workspace: string, application: string, source?: string) {
    if (source !== undefined && typeof source !== 'string') {
        throw new Error('Migration source must be a database identifier.');
    }
    const root = await realpath(workspace);
    const relative = path.relative(root, await realpath(application));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        [projectRoot, '.documentdb-migration'].includes(relative.split(path.sep)[0].toLowerCase())) {
        throw new Error('Choose an application folder inside the workspace, outside migration storage.');
    }
    const applicationPath = relative.split(path.sep).join('/') || '.';
    const id = scopeId(applicationPath);
    const storage = path.join(root, projectRoot);
    const draft: ScopedProject = { id, applicationPath, source: source ?? 'auto' };
    return { root, relative, storage, directory: path.join(storage, id), draft };
}

export async function inspectScopedProject(workspace: string, application: string, source?: string) {
    const { storage, directory, draft } = await scopedLocation(workspace, application, source);
    try {
        await checkedDirectory(storage, false);
        await checkedDirectory(directory, false);
        return { directory, ...await readProject(directory), exists: true };
    } catch (error) {
        if (!isMissing(error)) { throw error; }
        return { directory, project: draft, exists: false, needsRepair: false };
    }
}

export async function openScopedProject(workspace: string, application: string, source?: string) {
    const { root, relative, storage, directory, draft } = await scopedLocation(workspace, application, source);
    await ensureProjectIgnored(root);
    await checkedDirectory(storage);
    await checkedDirectory(directory);
    const manifest = path.join(directory, 'scope.json');
    let project = draft;
    try { await writeFile(manifest, JSON.stringify(project, null, 2), { flag: 'wx' }); }
    catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) { throw error; }
        const stored = await readProject(directory);
        project = stored.project;
        if (stored.needsRepair) {
            await replaceArtifact(manifest, JSON.stringify(project, null, 2));
        }
    }
    await Promise.all(phases.map(phase => checkedDirectory(path.join(directory, phase))));
    await importPreviousReports(root, directory, relative);
    return { project, directory };
}

async function importPreviousReports(root: string, directory: string, relative: string) {
    const label = (path.basename(relative) || 'workspace').replace(/[^a-z0-9_-]/giu, '_').slice(0, 40);
    const legacy = path.join(root, '.documentdb-migration');
    let previous: string;
    try {
        await checkedDirectory(legacy, false);
        previous = await checkedDirectory(path.join(legacy, `${label}-${createHash('sha256').update(relative).digest('hex')}`), false);
    } catch (error) {
        if (isMissing(error)) { return; }
        throw error;
    }
    for (const entry of await readdir(previous, { withFileTypes: true })) {
        if (!entry.isFile() || !legacyArtifact.test(entry.name)) { continue; }
        const phase = entry.name.startsWith('discovery-') ? 'discovery' : entry.name.startsWith('validation-') ? 'migration' : 'assessment';
        const report = legacyReport.exec(entry.name);
        if (report) {
            const [, stem] = report;
            const current = path.join(directory, phase);
            if (await artifactExists(path.join(current, `${stem}.md`)) ||
                await artifactExists(path.join(current, `${stem}-complete.md`))) { continue; }
        }
        try {
            await copyFile(path.join(previous, entry.name), path.join(directory, phase, entry.name), constants.COPYFILE_EXCL);
        } catch (error) {
            if (!hasErrorCode(error, 'EEXIST')) { throw error; }
        }
    }
}

function isLegacyExplorerSelection(value: unknown): boolean {
    return Array.isArray(value) && value.length > 0 && value.every(item =>
        item && typeof item === 'object' && item.scheme === 'file' && typeof item.path === 'string');
}

async function readProject(directory: string): Promise<{ project: ScopedProject; needsRepair: boolean }> {
    const manifest = path.join(directory, 'scope.json');
    if (!(await lstat(manifest)).isFile()) { throw new Error('Invalid migration project manifest.'); }
    const stored: Partial<Record<keyof ScopedProject, unknown>> | null = JSON.parse(await readFile(manifest, 'utf8'));
    if (!stored || typeof stored.applicationPath !== 'string' ||
        typeof stored.id !== 'string' || stored.id !== path.basename(directory) || stored.id !== scopeId(stored.applicationPath)) {
        throw new Error('Invalid migration project scope.');
    }
    const { id, applicationPath, source, discoveredSources } = stored;
    if (discoveredSources !== undefined && (!Array.isArray(discoveredSources) ||
        !discoveredSources.every(value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/u.test(value)) ||
        new Set(discoveredSources).size !== discoveredSources.length)) {
        throw new Error('Invalid discovered sources in scope.json.');
    }
    if (typeof source === 'string') {
        return { project: { id, applicationPath, source,
            ...(discoveredSources === undefined ? {} : { discoveredSources }) }, needsRepair: false };
    }
    if (isLegacyExplorerSelection(source)) {
        return { project: { id, applicationPath, source: 'auto' }, needsRepair: true };
    }
    throw new Error('Invalid migration source in scope.json.');
}

export async function listScopedProjects(workspace: string) {
    const root = path.join(await realpath(workspace), projectRoot);
    try { await checkedDirectory(root, false); }
    catch (error) { if (isMissing(error)) { return []; } throw error; }
    const projects: ScopedProject[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/-[a-f0-9]{64}$/u.test(entry.name)) { continue; }
        try { projects.push((await readProject(path.join(root, entry.name))).project); }
        catch (error) { if (!isMissing(error)) { throw error; } }
    }
    return projects;
}

export type ReportKind = 'discovery' | 'assessment' | 'blockers' | 'schema' | 'validation' | 'memory';
const legacyArtifact = /^(?:(?:discovery|assessment|validation)(?:-complete)?|blockers|schema|memory)-[a-f0-9]{64}\.(?:md|json|js)$/u;
const legacyReport = /^((?:discovery|assessment|validation)(?:-complete)?|blockers|schema|memory)-([a-f0-9]{64})\.md$/u;
const currentArtifact = /^(?:(?:(?:discovery|assessment|validation)(?:-complete)?|blockers|schema|memory)\.md|handoff-[a-z0-9][a-z0-9-]{0,79}\.md|migration-map\.json|schema-current-[a-f0-9]{64}\.(?:json|js|md))$/u;

async function artifactExists(file: string): Promise<boolean> {
    try {
        if (!(await lstat(file)).isFile()) { throw new Error('Migration artifacts must be regular files.'); }
        return true;
    } catch (error) {
        if (isMissing(error)) { return false; }
        throw error;
    }
}

export async function replaceArtifact(file: string, contents: string): Promise<void> {
    if (await artifactExists(file) && await readFile(file, 'utf8') === contents) { return; }
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, contents, { flag: 'wx' });
    try { await rename(temporary, file); }
    finally { await rm(temporary, { force: true }); }
}

const pendingSaves = new Map<string, Promise<unknown>>();

export async function saveInPhase<T>(directory: string, phase: Phase, save: (folder: string) => Promise<T>): Promise<T> {
    const folder = path.join(directory, phase);
    const pending = (pendingSaves.get(folder) ?? Promise.resolve()).then(async () => {
        await checkedDirectory(path.dirname(directory), false);
        await checkedDirectory(directory, false);
        await checkedDirectory(folder, false);
        return save(folder);
    });
    const tail = pending.catch(() => undefined);
    pendingSaves.set(folder, tail);
    try { return await pending; }
    finally { if (pendingSaves.get(folder) === tail) { pendingSaves.delete(folder); } }
}

export async function savePhaseReport(directory: string, phase: Phase, kind: ReportKind, contents: string, complete = false,
    discoveredSources?: string[]) {
    return saveInPhase(directory, phase, async folder => {
        const stem = `${kind}${complete ? '-complete' : ''}`;
        const file = path.join(folder, `${stem}.md`);
        await replaceArtifact(file, contents);
        const draft = path.join(folder, `${kind}.md`);
        if (complete && await artifactExists(draft)) { await rm(draft, { force: true }); }
        for (const previous of await phaseFiles(directory, phase)) {
            const match = legacyReport.exec(path.basename(previous));
            if (!match || (match[1] !== stem && !(complete && match[1] === kind))) { continue; }
            // Leave manually edited legacy files alone.
            if (createHash('sha256').update(await readFile(previous)).digest('hex') === match[2]) {
                await rm(previous, { force: true });
            }
        }
        if (discoveredSources !== undefined) {
            const { project } = await readProject(directory);
            await replaceArtifact(path.join(directory, 'scope.json'), JSON.stringify({ ...project, discoveredSources }, null, 2));
        }
        return file;
    });
}

export async function saveSchemaExport(directory: string, selection: string, contents: string, markdown: string, script?: string) {
    return saveInPhase(directory, 'assessment', async folder => {
        const key = createHash('sha256').update(selection).digest('hex');
        const base = path.join(folder, `schema-current-${key}`);
        const plan = `${base}.json`;
        const report = `${base}.md`;
        const executable = `${base}.js`;
        if (script === undefined && await artifactExists(executable)) { await rm(executable, { force: true }); }
        await replaceArtifact(plan, contents);
        await replaceArtifact(report, markdown);
        if (script === undefined) { return [plan, report]; }
        await replaceArtifact(executable, script);
        return [plan, report, executable];
    });
}

export async function isPhaseComplete(directory: string, phase: Phase): Promise<boolean> {
    return (await finalPhaseReports(directory, phase)).length > 0;
}

export async function finalPhaseReports(directory: string, phase: Phase): Promise<string[]> {
    const stem = `${completionReport[phase]}-complete`;
    return (await phaseFiles(directory, phase)).filter(file => {
        const name = path.basename(file);
        return name === `${stem}.md` || legacyReport.exec(name)?.[1] === stem;
    });
}

export async function phaseFiles(directory: string, phase: Phase) {
    await checkedDirectory(path.dirname(directory), false);
    await checkedDirectory(directory, false);
    const folder = await checkedDirectory(path.join(directory, phase), false);
    return (await readdir(folder, { withFileTypes: true })).filter(file => file.isFile() &&
        (legacyArtifact.test(file.name) || currentArtifact.test(file.name)))
        .map(file => path.join(folder, file.name));
}
