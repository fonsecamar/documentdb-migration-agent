import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { detectSdkMarkers, migrationRegistry } from './catalog';
import { loadMigrationMap, MapSelection, readMigrationMap, saveMigrationMap } from './migrationMap';
import { bindMigrationChat, checkCodeProtection, manageChatModels, requirePreviousPhases, requireSupportedSource, resolveApplicationFolder } from './migrationChat';
import { completionReport, ensureProjectIgnored, inspectScopedProject, isPhase, openScopedProject, Phase, ReportKind, savePhaseReport } from './projectStorage';
import { readToolFile as readFile, registerMigrationTool as register, workspaceFolder } from './toolUtils';
import { accessHandoff, HandoffInput } from './handoffStorage';

interface ApplicationScope {
    workspaceFolder?: string;
    applicationPath?: string;
}

interface SourceInput extends ApplicationScope {
    source: string;
}

interface MapToolInput extends ApplicationScope, MapSelection {
    action: 'read' | 'save' | 'upsert';
    phase: Phase;
    map?: unknown;
    expectedRevision?: string | null;
    reverifiedFiles?: string[];
}

const manifestExclude = '**/{.git,.documentdb-migrator,.documentdb-migration,node_modules,.venv,venv,bin,obj,target,build,dist,vendor}/**';
const maxManifestCount = 100;
const maxPlanBytes = 48 * 1024;

export function registerMigrationTools(context: vscode.ExtensionContext, refresh?: () => void): void {
    async function projectForTool(folder: vscode.WorkspaceFolder, application: vscode.Uri, chatToken: unknown, source?: string) {
        if (chatToken) { return openScopedProject(folder.uri.fsPath, application.fsPath, source); }
        const scope = await inspectScopedProject(folder.uri.fsPath, application.fsPath);
        if (!scope.exists) { throw new Error('Send a message to the DocumentDB Migration agent before creating a migration project.'); }
        return scope;
    }
    register(context, 'documentdb_migration_capabilities', () => migrationRegistry.capabilities());
    context.subscriptions.push(vscode.commands.registerCommand('documentdb-migrator.manageChatModels', manageChatModels));

    for (const adapter of migrationRegistry.connectedAdapters()) {
        adapter.registerTools(context, refresh);
    }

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
        if (!isPhase(input.phase) || !['read', 'save', 'upsert'].includes(input.action)) { throw new Error('Provide a map action and valid phase.'); }
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if (input.phase !== 'discovery') {
            await requirePreviousPhases(await inspectScopedProject(folder.uri.fsPath, application.fsPath), input.phase);
        }
        const { project, directory } = await projectForTool(folder, application, chatToken);
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        if (input.action !== 'read') {
            if (input.phase === 'migration' || (input.expectedRevision !== null && typeof input.expectedRevision !== 'string')) {
                throw new Error('Save only Discovery or Assessment maps with expectedRevision (null for the first snapshot in that phase).');
            }
            const saved = await saveMigrationMap(folder.uri.fsPath, directory, project.applicationPath,
                input.phase, input.map, input.expectedRevision, input.reverifiedFiles, input.action === 'upsert');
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

    register<ApplicationScope & HandoffInput>(context, 'documentdb_migration_handoff', async (input, token, chatToken) => {
        if (!isPhase(input.phase)) { throw new Error('Provide a valid handoff phase.'); }
        const folder = workspaceFolder(input.workspaceFolder);
        const application = await resolveApplicationFolder(folder, input.applicationPath ?? '.');
        if (input.phase !== 'discovery') {
            await requirePreviousPhases(await inspectScopedProject(folder.uri.fsPath, application.fsPath), input.phase);
        }
        const { directory } = await projectForTool(folder, application, chatToken);
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
        const handoff = await accessHandoff(directory, input);
        if (input.action === 'save') { refresh?.(); }
        return handoff;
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
        if (input.complete) { requireSupportedSource(project, phase); }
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

