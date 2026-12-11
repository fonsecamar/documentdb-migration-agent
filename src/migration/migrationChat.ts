import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { migrationRegistry } from './catalog';
import { git } from './git';
import { loadMigrationMap } from './migrationMap';
import { ensureProjectIgnored, finalPhaseReports, inspectScopedProject, isPhaseComplete, openScopedProject, Phase, phaseFiles, phases, projectRoot } from './projectStorage';

const agent = 'DocumentDB Migration';
const capabilitiesTool = 'documentdb_migration_capabilities';
const schemaTool = 'documentdb_migration_schema';
const coordinatorTools = [
    capabilitiesTool, 'documentdb_migration_code_protection',
    'documentdb_migration_bind', 'documentdb_migration_report', 'documentdb_migration_map'
];
export const manageChatModels = () => vscode.commands.executeCommand('workbench.action.chat.manage');

export async function resolveApplicationFolder(folder: vscode.WorkspaceFolder, relative: string): Promise<vscode.Uri> {
    if (!vscode.workspace.isTrusted || folder.uri.scheme !== 'file' || path.isAbsolute(relative) ||
        /^[a-z]:/iu.test(relative)) {
        throw new Error('Select a folder inside a trusted local workspace.');
    }
    const root = await realpath(folder.uri.fsPath);
    const candidate = await realpath(path.resolve(root, relative));
    const fromRoot = path.relative(root, candidate);
    if (path.isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) ||
        !(await stat(candidate)).isDirectory()) {
        throw new Error('The application folder must be inside the selected workspace.');
    }
    return vscode.Uri.joinPath(folder.uri, ...fromRoot.split(path.sep).filter(Boolean));
}

export async function checkCodeProtection(directory: string, workspace: string) {
    try {
        await git(directory, 'rev-parse', '--verify', 'HEAD');
        const repository = await git(directory, 'rev-parse', '--show-toplevel');
        const relative = path.relative(repository, await realpath(workspace));
        const statusPathspec = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
            ? []
            : ['--', `:(top,exclude,literal)${path.join(relative, projectRoot).split(path.sep).join('/')}`];
        const [branch, status] = await Promise.all([
            git(directory, 'branch', '--show-current'),
            git(directory, 'status', '--porcelain=v1', '--untracked-files=normal', ...statusPathspec)
        ]);
        if (!branch || status || /^(main|master|develop|development|trunk|release(?:\/.*)?)$/iu.test(branch)) {
            return {
                needsReview: true, branch: branch || null, dirty: Boolean(status),
                guidance: 'A new branch or backup is recommended, not required. You can explicitly choose to continue on the current checkout. Preserve existing uncommitted changes; creating a branch alone does not save them.'
            };
        }
        return {
            needsReview: false, branch, dirty: false,
            guidance: 'The current branch is clean. You can proceed on this branch or choose a separate branch or backup.'
        };
    } catch (error) {
        const message = error instanceof Error && 'code' in error && error.code === 'ENOENT'
            ? 'Git is not installed or available on PATH.'
            : 'Could not verify a Git branch with a committed baseline.';
        return { needsReview: true, branch: null, dirty: null, guidance: `${message} A backup is recommended. Proceed on the current checkout only if you explicitly accept this risk.` };
    }
}

let opening: Promise<unknown> = Promise.resolve();

const sessionKey = (folder: vscode.WorkspaceFolder, id: string, phase: Phase) =>
    `documentdb-migrator.session:${folder.uri.toString()}:${id}:${phase}`;

export function migrationChatResource(token: unknown): string | undefined {
    if (!token || typeof token !== 'object' || !('sessionResource' in token)) { return undefined; }
    const uri = token.sessionResource;
    if (!uri || typeof uri !== 'object' || !('scheme' in uri) || uri.scheme !== 'vscode-chat-session' ||
        !('authority' in uri) || typeof uri.authority !== 'string' || !/^[a-z0-9-]+$/u.test(uri.authority) ||
        !('path' in uri) || typeof uri.path !== 'string' || !/^\/[a-z0-9_-]+$/iu.test(uri.path)) {
        return undefined;
    }
    return vscode.Uri.from({ scheme: uri.scheme, authority: uri.authority, path: uri.path }).toString();
}

export async function bindMigrationChat(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder,
    id: string, phase: Phase, token: unknown) {
    const resource = migrationChatResource(token);
    if (!resource) { return false; }
    const key = sessionKey(folder, id, phase);
    const existing = context.workspaceState.get<string>(key);
    if (existing && existing !== resource) { return false; }
    if (!existing) { await context.workspaceState.update(key, resource); }
    return true;
}

const phasePrompts: Record<Phase, string> = {
    discovery: 'Identify the databases, languages and data-access code in scope. Save a Discovery report with the evidence, estimated effort and open questions. Do not change the application or its schema.',
    assessment: 'Use the Discovery evidence to trace actual persistence behavior. Resolve routine design choices and save one recommended plan for application, schema and provisioning changes, with evidence, parity checks and any genuine blockers. Leave the final decision to me. Do not change the application or its schema.',
    migration: 'Review the Assessment proposal for application and database provisioning changes and check that the code is protected. Wait for my explicit approval in this chat before making any changes. Preserve the existing deployment workflow; do not deploy, execute DDL, or move data.'
};

export async function checkMigrationChatAvailability(): Promise<void> {
    const chat = vscode.workspace.getConfiguration('chat');
    if (chat.get<boolean>('agent.enabled') === false) {
        throw new Error('VS Code Agent mode is disabled (chat.agent.enabled). Enable it if your policy allows it.');
    }
    if (chat.get<boolean>('extensionTools.enabled') === false) {
        throw new Error('VS Code extension tools are disabled (chat.extensionTools.enabled). Enable them if your policy allows it.');
    }
    // Test the live tool registration rather than the asynchronously updated vscode.lm.tools snapshot.
    try {
        const result = await vscode.lm.invokeTool(capabilitiesTool, { input: {}, toolInvocationToken: undefined });
        if (!(result.content[0] instanceof vscode.LanguageModelTextPart)) {
            throw new Error('The capabilities tool did not return a response.');
        }
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not invoke the DocumentDB capabilities tool: ${detail}`, { cause: error });
    }

    // VS Code publishes tool-list changes asynchronously. Allow the initial snapshot to catch up.
    const deadline = Date.now() + 3000;
    for (;;) {
        const available = new Set(vscode.lm.tools.map(tool => tool.name));
        const missing = migrationChatTools().filter(tool => !available.has(tool));
        if (!missing.length) { return; }
        if (Date.now() >= deadline) {
            throw new Error(`VS Code did not load the DocumentDB Chat tools: ${missing.join(', ')}. ` +
                'Fully quit VS Code (all windows), reopen the workspace, and try again. Reload Window alone may not refresh the tools after a VSIX update.');
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

function migrationChatTools(): string[] {
    return migrationRegistry.connectedAdapters().length ? [...coordinatorTools, schemaTool] : coordinatorTools;
}

export async function requirePreviousPhases(scoped: { exists: boolean; directory: string }, phase: Phase): Promise<void> {
    for (const previous of phases.slice(0, phases.indexOf(phase))) {
        if (!scoped.exists || !await isPhaseComplete(scoped.directory, previous)) {
            throw new Error(`Complete ${previous} in the DocumentDB Migration Explorer before starting ${phase}.`);
        }
    }
}

export function openMigrationChat(uri?: vscode.Uri, sourceOrSelection?: string | readonly vscode.Uri[], phase: Phase = 'discovery',
    context?: vscode.ExtensionContext, fresh = false, refresh?: () => void): Promise<void> {
    const launch = async () => {
        // Explorer passes the selected resources as its second command argument.
        if (sourceOrSelection !== undefined && typeof sourceOrSelection !== 'string' && !Array.isArray(sourceOrSelection)) {
            throw new Error('Migration source must be a database identifier.');
        }
        const source = typeof sourceOrSelection === 'string' ? sourceOrSelection : undefined;
        const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) :
            (vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0] :
                await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select the application folder' }));
        if (!folder) {
            if (uri || !vscode.workspace.workspaceFolders?.length) {
                throw new Error('Open an application folder in the Explorer first.');
            }
            return;
        }
        const applicationPath = uri ? path.relative(folder.uri.fsPath, uri.fsPath) || '.' : '.';
        const application = await resolveApplicationFolder(folder, applicationPath);
        const scoped = await inspectScopedProject(folder.uri.fsPath, application.fsPath, source);
        await requirePreviousPhases(scoped, phase);
        const key = sessionKey(folder, scoped.project.id, phase);
        const saved = context?.workspaceState.get<string>(key);
        const commands = await vscode.commands.getCommands();
        const toolsInclude = ['agent', ...migrationChatTools()];
        const reports = !fresh && scoped.exists && (phase === 'discovery' || phase === 'assessment')
            ? await finalPhaseReports(scoped.directory, phase) : [];
        const canResume = !fresh && saved && commands.includes('_chat.voice.switchToSession');
        if (canResume) {
            await vscode.commands.executeCommand('workbench.action.chat.open');
            if (await vscode.commands.executeCommand<boolean>('_chat.voice.switchToSession', saved)) {
                await vscode.commands.executeCommand('workbench.action.chat.open', { mode: agent, toolsInclude });
                return;
            }
        }
        if (reports.length) {
            const candidates = await Promise.all(reports.map(async file => ({ file, time: (await stat(file)).mtimeMs })));
            candidates.sort((left, right) => right.time - left.time);
            await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(candidates[0].file));
            return;
        }
        await checkMigrationChatAvailability();
        if (!canResume) { await vscode.commands.executeCommand('workbench.action.chat.open'); }
        if (scoped.exists) { await ensureProjectIgnored(folder.uri.fsPath); }
        const protection = await checkCodeProtection(application.fsPath, folder.uri.fsPath);
        await vscode.commands.executeCommand('workbench.action.chat.newLocalChat');
        if (commands.includes('_chat.voice.getCurrentSession')) {
            const session = await vscode.commands.executeCommand<string | undefined>('_chat.voice.getCurrentSession');
            if (!session?.startsWith('vscode-chat-session:')) {
                throw new Error('VS Code did not open a Local Chat session. Select Local in the Chat session picker. If Local is unavailable, check your VS Code policy.');
            }
        }
        if (saved && context) { await context.workspaceState.update(key, undefined); }
        const selectedSource = source ?? scoped.project.source;
        const { directory, project } = scoped.exists && !scoped.needsRepair ? scoped
            : await openScopedProject(folder.uri.fsPath, application.fsPath, selectedSource);
        if (!scoped.exists || scoped.needsRepair) { refresh?.(); }
        const files = (await Promise.all(phases.slice(0, phases.indexOf(phase) + 1).map(async step => {
            const candidates = await Promise.all((await phaseFiles(directory, step)).filter(file => file.endsWith('.md') &&
                !path.basename(file).startsWith('schema-current-'))
                .map(async file => ({ file, time: (await stat(file)).mtimeMs })));
            const isFinal = (file: string) => /-complete(?:-|\.md$)/u.test(path.basename(file));
            return candidates.sort((left, right) => Number(isFinal(right.file)) -
                Number(isFinal(left.file)) || right.time - left.time).slice(0, 4).map(({ file }) => vscode.Uri.file(file));
        }))).flat();
        const phaseName = phase[0].toUpperCase() + phase.slice(1);
        const sourceLabel = (id: string) => migrationRegistry.capabilities().sources.find(source => source.id === id)?.label ?? id;
        const sources = project.discoveredSources;
        const map = await loadMigrationMap(directory, project.applicationPath, phase);
        const mapGuidance = map
            ? `Migration map: ${map.phase}, revision ${map.revision}, ${map.entries.length} entries. Use documentdbMigrationMap to read summary pages and freshness, then only the IDs needed for each specialist. Do not rediscover covered paths.`
            : 'Migration map: not available. Reuse attached reports and prior findings to build the structured map during Discovery or Assessment; investigate only missing evidence.';
        const sourceLine = phase === 'discovery'
            ? `Source database: ${selectedSource === 'auto' ? 'Detect automatically' : sourceLabel(selectedSource)}`
            : sources === undefined
                ? `Source databases: Reuse the confirmed sources in the attached Discovery report.${selectedSource === 'auto' ? '' : ` Initial selection: ${sourceLabel(selectedSource)}.`}`
                : `Source databases confirmed by Discovery: ${sources.map(sourceLabel).join(', ') || 'None confirmed; review the Discovery findings.'}`;
        const modelGuidance = vscode.workspace.getConfiguration('documentdb-migrator.chat').get<string>('modelMode') === 'external'
            ? '\n\nUse the model selected in VS Code Chat.' : '';
        await vscode.commands.executeCommand('workbench.action.chat.open', {
            mode: agent,
            toolsInclude,
            query: [
                `Start ${phaseName} for my Azure DocumentDB migration. Do not move any data.`,
                `Workspace: ${JSON.stringify(folder.name)}\nApplication folder: ${JSON.stringify(project.applicationPath)}${project.applicationPath === '.' ? ' (workspace root)' : ''}\n${sourceLine}`,
                phasePrompts[phase],
                mapGuidance,
                `Code protection: ${protection.guidance}`
            ].join('\n\n') + modelGuidance,
            ...(files.length ? { attachFiles: files } : {}),
            isPartialQuery: false
        });
    };
    const next = opening.then(launch);
    opening = next.catch(() => undefined);
    return next;
}
