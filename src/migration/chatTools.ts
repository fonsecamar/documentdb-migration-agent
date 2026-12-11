import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { detectSdkMarkers, migrationRegistry } from './catalog';
import type { SchemaPlan } from './registry';
import { renderSchemaReport } from './schemaReport';
import { Logger } from '../utils/logger';
import { bindMigrationChat, checkCodeProtection, manageChatModels, migrationChatResource, requirePreviousPhases, resolveApplicationFolder } from './migrationChat';
import { completionReport, ensureProjectIgnored, inspectScopedProject, isPhase, openScopedProject, Phase, ReportKind, savePhaseReport, saveSchemaExport } from './projectStorage';
import { loadMigrationMap, MapSelection, readMigrationMap, saveMigrationMap } from './migrationMap';

interface ApplicationScope {
    workspaceFolder?: string;
    applicationPath?: string;
}

interface SourceInput extends ApplicationScope {
    source: string;
}

interface MapToolInput extends ApplicationScope, MapSelection {
    action: 'read' | 'save';
    phase: Phase;
    map?: unknown;
    expectedRevision?: string | null;
    reverifiedFiles?: string[];
}

interface SchemaInput extends SourceInput {
    accountId?: string;
    metadataFile?: string;
    database?: string;
    containers?: string[];
    save?: boolean;
    sampleDocument?: boolean;
}

const result = (value: object) =>
    new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(value))]);

const manifestExclude = '**/{.git,.documentdb-migrator,.documentdb-migration,node_modules,.venv,venv,bin,obj,target,build,dist,vendor}/**';
const maxManifestCount = 100;
const maxFileBytes = 256 * 1024;
const maxPlanBytes = 48 * 1024;

function workspaceFolder(name?: string): vscode.WorkspaceFolder {
    if (!vscode.workspace.isTrusted) {
        throw new Error('Migration tools require a trusted workspace.');
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => name === undefined || folder.name === name);
    if (folders.length !== 1 || folders[0].uri.scheme !== 'file') {
        throw new Error('Select exactly one local workspace folder; supply its Explorer name for a multi-root workspace.');
    }
    return folders[0];
}

function within(root: string, candidate: string): string {
    const relative = path.relative(root, candidate);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('Migration input or output must be inside the selected workspace folder.');
    }
    return relative;
}

async function readFile(root: string, candidate: string, token: vscode.CancellationToken): Promise<string> {
    if (token.isCancellationRequested) {
        throw new vscode.CancellationError();
    }
    within(root, candidate);
    const resolved = await realpath(candidate);
    within(root, resolved);
    const handle = await open(resolved, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxFileBytes) {
            throw new Error(`Input must be a regular file no greater than ${maxFileBytes / 1024} KiB.`);
        }
        const buffer = Buffer.alloc(maxFileBytes + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > maxFileBytes || bytesRead !== stat.size) {
            throw new Error('Input changed while it was being read. Retry with a stable file.');
        }
        return buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/u, '');
    } finally {
        await handle.close();
    }
}

function register<T>(
    context: vscode.ExtensionContext, name: string,
    invoke: (input: T, token: vscode.CancellationToken, chatToken: unknown) => Promise<object> | object
): void {
    context.subscriptions.push(vscode.lm.registerTool<T>(name, {
        async invoke(options, token) {
            try {
                return result(await invoke(options.input, token, options.toolInvocationToken));
            } catch (error) {
                if (error instanceof vscode.CancellationError || token.isCancellationRequested) {
                    throw new vscode.CancellationError();
                }
                Logger.getInstance().warn(`Migration tool ${name} did not complete.`);
                throw error;
            }
        }
    }));
}

export function registerMigrationTools(context: vscode.ExtensionContext, refresh?: () => void): void {
    const accountApprovals = new Map<string, Promise<boolean>>();

    async function approveAccountRead(accountId: string, application: vscode.Uri, folder: vscode.WorkspaceFolder,
        token: vscode.CancellationToken, chatToken: unknown) {
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        const chat = migrationChatResource(chatToken);
        const key = chat && JSON.stringify([chat, folder.uri.fsPath, application.fsPath, accountId.toLowerCase()]);
        const ask = async () => await vscode.window.showInformationMessage(
            `Allow read-only Azure management metadata access for ${accountId}?`,
            {
                modal: true,
                detail: `Application: ${path.relative(folder.uri.fsPath, application.fsPath) || '.'}\n` +
                    `Allow metadata for databases and containers in this account ${key ? 'in this chat' : 'for this request'}. ` +
                    'This includes partition keys, indexes, TTL, and throughput. No database records are read or written.'
            },
            'Allow Metadata Access') === 'Allow Metadata Access';
        let approval = key ? accountApprovals.get(key) : undefined;
        if (!approval) {
            approval = ask();
            if (key) { accountApprovals.set(key, approval); }
        }
        let approved = false;
        try { approved = await approval; }
        finally {
            if (!approved && key && accountApprovals.get(key) === approval) { accountApprovals.delete(key); }
        }
        if (!approved || token.isCancellationRequested) { throw new vscode.CancellationError(); }
    }

    async function projectForTool(folder: vscode.WorkspaceFolder, application: vscode.Uri, chatToken: unknown, source?: string) {
        if (chatToken) { return openScopedProject(folder.uri.fsPath, application.fsPath, source); }
        const scope = await inspectScopedProject(folder.uri.fsPath, application.fsPath);
        if (!scope.exists) { throw new Error('Send a message to the DocumentDB Migration agent before creating a migration project.'); }
        return scope;
    }
    register(context, 'documentdb_migration_capabilities', () => migrationRegistry.capabilities());
    context.subscriptions.push(vscode.commands.registerCommand('documentdb-migrator.manageChatModels', manageChatModels));

    const connectedAdapters = migrationRegistry.connectedAdapters();
    for (const { credential } of connectedAdapters) {
        if (credential) {
            context.subscriptions.push(vscode.commands.registerCommand(credential.command, () => credential.configure(context)));
        }
    }
    if (connectedAdapters.length) { register<SchemaInput>(context, 'documentdb_migration_schema', async (input, token, chatToken) => {
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        const adapter = migrationRegistry.connectedAdapter(input.source);
        if (input.sampleDocument !== undefined && typeof input.sampleDocument !== 'boolean') {
            throw new Error('sampleDocument must be a boolean.');
        }
        if (input.sampleDocument && !adapter.sample) {
            throw new Error('Document sampling is not available for this source.');
        }
        const sampleCollection = input.sampleDocument && input.containers?.length === 1 ? input.containers[0] : undefined;
        if (input.sampleDocument && (input.metadataFile !== undefined || !input.accountId || !input.database || !sampleCollection)) {
            throw new Error('Sampling requires an Azure account, one database, and exactly one container.');
        }
        let response: SchemaPlan;
        let metadataOrigin: 'file' | 'azure';
        let selection: string;
        if (input.metadataFile !== undefined) {
            if (input.accountId !== undefined || input.database !== undefined || input.containers !== undefined) {
                throw new Error('Provide either a metadata file or an Azure account and optional selection, not both.');
            }
            if (typeof input.metadataFile !== 'string' || path.isAbsolute(input.metadataFile) ||
                /^[a-z]:/iu.test(input.metadataFile) || path.extname(input.metadataFile).toLowerCase() !== '.json') {
                throw new Error('Provide a workspace-relative source metadata .json file.');
            }
            const root = await realpath(folder.uri.fsPath);
            const candidate = path.resolve(root, input.metadataFile);
            const relative = within(root, candidate);
            const approved = await vscode.window.showInformationMessage(
                `Read source metadata from ${path.relative(root, candidate)}?`,
                { modal: true, detail: 'Use only container configuration, not database records or credentials. No Azure connection will be made.' },
                'Read Metadata');
            if (approved !== 'Read Metadata' || token.isCancellationRequested) { throw new vscode.CancellationError(); }
            const contents = await readFile(root, candidate, token);
            let metadata: unknown;
            try { metadata = JSON.parse(contents); }
            catch (error) { throw new Error('The source metadata file is not valid JSON.', { cause: error }); }
            response = adapter.planFile(metadata);
            metadataOrigin = 'file';
            selection = JSON.stringify([input.source, metadataOrigin, relative]);
        } else {
            if (typeof input.accountId !== 'string') {
                throw new Error('Provide an Azure ARM account resource ID or a workspace-relative source metadata file.');
            }
            const scope = { accountId: input.accountId, database: input.database, containers: input.containers };
            adapter.validateScope(scope);
            await approveAccountRead(input.accountId, application, folder, token, chatToken);
            const connected = await adapter.read(context, scope, token);
            if (!('version' in connected)) { return connected; }
            response = connected;
            metadataOrigin = 'azure';
            selection = JSON.stringify([input.source, metadataOrigin, input.accountId.toLowerCase(), input.database,
                [...new Set(input.containers)].sort()]);
        }
        const { script, ...plan } = response;
        const guidance = await adapter.readGuidance?.();
        const payload = metadataOrigin === 'file' ? { ...plan, guidance, metadataOrigin } : { ...plan, guidance };
        const json = JSON.stringify(payload);
        if (Buffer.byteLength(json) > maxPlanBytes) {
            throw new Error('Schema plan exceeds 48 KiB. Select fewer containers.');
        }
        const revision = createHash('sha256').update(json).digest('hex');
        let syntheticExample: Record<string, unknown> | null | undefined;
        if (input.accountId && input.database && sampleCollection && adapter.sample) {
            if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
            const approved = await vscode.window.showInformationMessage(
                `Sample one source document from ${input.database}/${sampleCollection}?`,
                {
                    modal: true,
                    detail: `Azure account: ${input.accountId}\nThis is separate from metadata access. The extension reads at most one result to infer shape. ` +
                        'Only supported field names and types are retained; all values are replaced locally. No original document is shared or saved.'
                },
                'Allow One Sample');
            if (approved !== 'Allow One Sample' || token.isCancellationRequested) { throw new vscode.CancellationError(); }
            syntheticExample = await adapter.sample(context, input.accountId, input.database, sampleCollection, token);
        }
        const schema = { ...payload, revision, mongoshAvailable: script !== undefined, syntheticExample };
        if (!input.save) { return schema; }
        const { directory } = await projectForTool(folder, application, chatToken, input.source);
        const files = await saveSchemaExport(directory, selection, `${JSON.stringify(schema, null, 2)}\n`,
            renderSchemaReport(plan, metadataOrigin, revision, syntheticExample), script);
        refresh?.();
        return { ...schema, files };
    }); }

    register<SourceInput>(context, 'documentdb_migration_inventory', async (input, token) => {
        const sources = input.source === 'auto' ? migrationRegistry.capabilities().sources
            .filter(source => source.applicationLanguages.length > 0).map(source => source.id) : [input.source];
        const adapters = sources.flatMap(source => migrationRegistry.applicationAdapters(source));
        if (adapters.length === 0) {
            throw new Error(`Application migration is not registered for ${input.source}.`);
        }
        const folder = workspaceFolder(input.workspaceFolder);
        const root = await realpath(folder.uri.fsPath);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        const applicationRoot = await realpath(application.fsPath);
        const projects = await Promise.all(adapters.map(async ({ language, recipe }) => {
            const glob = language.manifests.length === 1 ? language.manifests[0] : `{${language.manifests.join(',')}}`;
            const manifests = await vscode.workspace.findFiles(new vscode.RelativePattern(application, glob), manifestExclude, maxManifestCount + 1, token);
            if (manifests.length > maxManifestCount) {
                throw new Error(`More than ${maxManifestCount} ${language.label} manifests found. Open a narrower workspace folder.`);
            }
            const detected: { file: string; sdkMarkers: string[] }[] = [];
            for (const uri of manifests) {
                const file = path.relative(folder.uri.fsPath, uri.fsPath);
                const contents = await readFile(applicationRoot, path.resolve(root, file), token);
                const sdkMarkers = detectSdkMarkers(contents, recipe.sdkMarkers);
                if (sdkMarkers.length) {
                    detected.push({ file: file.split(path.sep).join('/'), sdkMarkers });
                }
            }
            return { source: recipe.source, language: language.id, targetDriver: language.targetDriver, skill: language.skill, manifestsScanned: manifests.length, detected };
        }));
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        return {
            workspaceFolder: folder.name, applicationPath: input.applicationPath ?? '.', source: input.source,
            sourceSkill: migrationRegistry.sourceSkill(input.source),
            projects, evidence: 'Manifest leads only; verify SDK usage and unregistered bindings in source code.'
        };
    });

    register<ApplicationScope>(context, 'documentdb_migration_code_protection', async input => {
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if ((await inspectScopedProject(folder.uri.fsPath, application.fsPath)).exists) {
            await ensureProjectIgnored(folder.uri.fsPath);
        }
        return checkCodeProtection(application.fsPath, folder.uri.fsPath);
    });

    register<ApplicationScope & { phase: Phase; source?: string }>(context, 'documentdb_migration_bind', async (input, token, chatToken) => {
        if (!isPhase(input.phase)) { throw new Error('Invalid migration phase.'); }
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        if (input.phase !== 'discovery') {
            await requirePreviousPhases(await inspectScopedProject(folder.uri.fsPath, application.fsPath), input.phase);
        }
        const { project, directory } = await projectForTool(folder, application, chatToken, input.source);
        const map = await loadMigrationMap(directory, project.applicationPath, input.phase);
        refresh?.();
        return {
            historyLinked: await bindMigrationChat(context, folder, project.id, input.phase, chatToken),
            migrationMap: map ? { available: true, phase: map.phase, revision: map.revision, entryCount: map.entries.length,
                saveRevision: map.phase === input.phase ? map.revision : null } : { available: false },
            ...(input.phase !== 'discovery' && project.discoveredSources !== undefined
                ? { discoveredSources: project.discoveredSources } : {})
        };
    });

    register<MapToolInput>(context, 'documentdb_migration_map', async (input, token, chatToken) => {
        if (!isPhase(input.phase) || !['read', 'save'].includes(input.action)) { throw new Error('Provide a map action and valid phase.'); }
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if (input.phase !== 'discovery') {
            await requirePreviousPhases(await inspectScopedProject(folder.uri.fsPath, application.fsPath), input.phase);
        }
        const { project, directory } = await projectForTool(folder, application, chatToken);
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        if (input.action === 'save') {
            if (input.phase === 'migration' || (input.expectedRevision !== null && typeof input.expectedRevision !== 'string')) {
                throw new Error('Save only Discovery or Assessment maps with expectedRevision (null for the first snapshot in that phase).');
            }
            const saved = await saveMigrationMap(folder.uri.fsPath, directory, project.applicationPath,
                input.phase, input.map, input.expectedRevision, input.reverifiedFiles);
            refresh?.();
            return saved;
        }
        const map = await loadMigrationMap(directory, project.applicationPath, input.phase);
        if (!map) {
            return { available: false, guidance: 'No migration map exists. Reuse existing reports to fill the missing structured evidence; do not restart Discovery.' };
        }
        return { available: true, ...await readMigrationMap(folder.uri.fsPath, map, input),
            saveRevision: map.phase === input.phase ? map.revision : null };
    });

    register<ApplicationScope & { report: string; phase?: Phase; complete?: boolean; kind: ReportKind; discoveredSources?: string[] }>(
        context, 'documentdb_migration_report', async (input, token, chatToken) => {
        if (!['discovery', 'assessment', 'blockers', 'schema', 'validation', 'memory'].includes(input.kind) ||
            (input.phase !== undefined && !isPhase(input.phase)) || (input.kind === 'memory' && !input.phase) ||
            typeof input.report !== 'string' || !input.report.trim() || Buffer.byteLength(input.report) > maxPlanBytes) {
            throw new Error('Provide a non-empty migration report up to 48 KiB with a supported kind.');
        }
        if (input.complete !== undefined && typeof input.complete !== 'boolean') { throw new Error('complete must be a boolean.'); }
        const phase = input.phase ?? (input.kind === 'discovery' ? 'discovery' : input.kind === 'validation' ? 'migration' : 'assessment');
        if (input.complete && input.kind !== completionReport[phase]) {
            throw new Error(`Only a final ${completionReport[phase]} report can complete ${phase}.`);
        }
        if (input.discoveredSources !== undefined) {
            const registered = new Set(migrationRegistry.capabilities().sources.map(source => source.id));
            if (phase !== 'discovery' || !input.complete || !Array.isArray(input.discoveredSources) ||
                !input.discoveredSources.every(id => registered.has(id)) ||
                new Set(input.discoveredSources).size !== input.discoveredSources.length) {
                throw new Error('Provide unique registered source IDs only on a final Discovery report.');
            }
        }
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        const { directory, project } = await projectForTool(folder, application, chatToken);
        if (phase === 'assessment' && input.complete) {
            const map = await loadMigrationMap(directory, project.applicationPath, phase);
            if (map?.phase !== 'assessment') {
                throw new Error('Save an Assessment migration map before completing the Assessment report. Reuse existing evidence rather than restarting Discovery.');
            }
        }
        const file = await savePhaseReport(directory, phase, input.kind, input.report, input.complete, input.discoveredSources);
        refresh?.();
        return { file };
    });
}

