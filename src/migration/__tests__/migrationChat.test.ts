import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Uri } from 'vscode';
import { checkMigrationChatAvailability, openMigrationChat } from '../migrationChat';
import { registerMigrationTools } from '../chatTools';
import { isPhaseComplete, listScopedProjects, openScopedProject, phases } from '../projectStorage';

jest.mock('node:child_process', () => ({
    execFile: (_file: string, args: string[], _options: object,
        callback: (error: Error | null, result?: { stdout: string }) => void) => {
        const command = args[5];
        callback(null, { stdout: command === 'branch' ? 'main\n' : '' });
    }
}));

jest.mock('vscode', () => ({
    Uri: { from: ({ scheme, authority, path }: { scheme: string; authority: string; path: string }) =>
        ({ toString: () => `${scheme}://${authority}${path}` }),
        file: (fsPath: string) => ({ fsPath, scheme: 'file' }), joinPath: (uri: { fsPath: string; scheme: string }, ...parts: string[]) =>
        ({ ...uri, fsPath: path.join(uri.fsPath, ...parts) }) },
    workspace: { isTrusted: true, getWorkspaceFolder: jest.fn(), getConfiguration: jest.fn(() => ({ get: jest.fn() })) },
    window: {
        showWarningMessage: jest.fn(), showInformationMessage: jest.fn(),
        createOutputChannel: () => ({ appendLine: jest.fn() })
    },
    LanguageModelTextPart: class LanguageModelTextPart { constructor(readonly value?: string) {} },
    LanguageModelToolResult: class LanguageModelToolResult { constructor(readonly content: unknown[]) {} },
    CancellationError: class CancellationError extends Error {},
    lm: { tools: [], invokeTool: jest.fn(), registerTool: jest.fn() },
    commands: { executeCommand: jest.fn(), getCommands: jest.fn(), registerCommand: jest.fn() }
}));

const vscode = jest.requireMock('vscode');

beforeEach(() => {
    vscode.lm.tools = ['capabilities', 'code_protection', 'bind', 'report', 'map', 'handoff', 'schema'].map(name => ({ name: `documentdb_migration_${name}` }));
    vscode.lm.invokeTool.mockReset().mockResolvedValue({ content: [new vscode.LanguageModelTextPart()] });
});

test('rerunning Assessment updates the final report and removes superseded generated reports', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-rerun-'));
    try {
        vscode.workspace.workspaceFolders = [{ name: 'workspace', uri: Uri.file(root) }];
        const { directory } = await openScopedProject(root, root);
        const assessment = path.join(directory, 'assessment');
        const legacyName = (report: string) => `assessment-complete-${createHash('sha256').update(report).digest('hex')}.md`;
        for (const report of ['First legacy report', 'Second legacy report']) {
            await writeFile(path.join(assessment, legacyName(report)), report);
        }
        const edited = legacyName('Original legacy report');
        await writeFile(path.join(assessment, edited), 'Manually edited report');
        await writeFile(path.join(assessment, 'notes.md'), 'My notes');
        vscode.lm.registerTool.mockClear();
        const subscriptions: import('vscode').Disposable[] = [];
        registerMigrationTools({ subscriptions } as import('vscode').ExtensionContext);
        const [, tool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_report');
        const save = async (report: string, complete = false) => JSON.parse((await tool.invoke({
            input: { kind: 'assessment', report, complete }
        }, { isCancellationRequested: false })).content[0].value).file;

        expect(await isPhaseComplete(directory, 'assessment')).toBe(true);
        await save('Assessment draft');
        await expect(save('Proposal without a map', true)).rejects.toThrow('Save an Assessment migration map');
        await writeFile(path.join(directory, 'discovery', 'discovery-complete.md'), 'Existing discovery');
        const [, mapTool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_map');
        await mapTool.invoke({ input: {
            phase: 'assessment', action: 'save', expectedRevision: null,
            map: { version: 1, coverage: 'Legacy regression fixture; no operations in scope.', gaps: [], entries: [] }
        } }, { isCancellationRequested: false });
        const first = await save('Current proposal', true);
        const second = await save('Updated proposal', true);
        expect(second).toBe(first);
        expect(await readFile(second, 'utf8')).toBe('Updated proposal');
        expect(await isPhaseComplete(directory, 'assessment')).toBe(true);
        expect((await readdir(assessment)).sort()).toEqual([edited, 'assessment-complete.md', 'migration-map.json', 'notes.md'].sort());
    } finally {
        vscode.workspace.workspaceFolders = undefined;
        vscode.commands.executeCommand.mockClear();
        await rm(root, { recursive: true, force: true });
    }
});

test('blocks later phase launches and tool binding after Discovery confirms no supported sources', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-no-source-'));
    try {
        const uri = Uri.file(root);
        const folder = { name: 'workspace', uri };
        vscode.workspace.workspaceFolders = [folder];
        vscode.workspace.getWorkspaceFolder.mockReturnValue(folder);
        vscode.commands.executeCommand.mockClear();
        const { directory } = await openScopedProject(root, root, 'cassandra');
        vscode.lm.registerTool.mockClear();
        const subscriptions: import('vscode').Disposable[] = [];
        registerMigrationTools({ subscriptions } as import('vscode').ExtensionContext);
        const invoke = async (name: string, input: object) => {
            const [, tool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === `documentdb_migration_${name}`);
            return tool.invoke({ input }, { isCancellationRequested: false });
        };
        await invoke('report', { kind: 'discovery', report: 'Found only an unsupported source.', complete: true, discoveredSources: [] });
        expect(await isPhaseComplete(directory, 'discovery')).toBe(true);
        for (const phase of ['assessment', 'migration'] as const) {
            await expect(openMigrationChat(uri, undefined, phase)).rejects.toThrow('No supported source found');
            await expect(invoke('bind', { phase })).rejects.toThrow('No supported source found');
        }
        await expect(invoke('report', { kind: 'assessment', report: 'Cannot advance.', complete: true }))
            .rejects.toThrow('No supported source found');
        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
        vscode.workspace.workspaceFolders = undefined;
        await rm(root, { recursive: true, force: true });
    }
});

test('registers the selected folder and refreshes Explorer on explicit start before sending a readable Discovery prompt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-chat-'));
    try {
        const uri = Uri.file(path.join(root, 'apps', 'orders'));
        await mkdir(uri.fsPath, { recursive: true });
        vscode.workspace.getWorkspaceFolder.mockReturnValue({ name: 'workspace', uri: { scheme: 'file', fsPath: root } });
        vscode.commands.getCommands.mockResolvedValue(['_chat.voice.getCurrentSession']);
        const refresh = jest.fn();
        vscode.commands.executeCommand.mockImplementation(async (command: string, args?: object) => {
            if (command === '_chat.voice.getCurrentSession') { return 'vscode-chat-session://local/chat'; }
            if (args) {
                expect(await listScopedProjects(root)).toEqual([
                    expect.objectContaining({ applicationPath: 'apps/orders', source: 'cassandra' })
                ]);
                expect(refresh).toHaveBeenCalledTimes(1);
            }
            return undefined;
        });
        expect(await readdir(root)).not.toContain('.documentdb-migrator');
        const registeredTools = vscode.lm.tools;
        vscode.lm.tools = [];
        vscode.lm.invokeTool.mockImplementationOnce(async () => {
            setTimeout(() => { vscode.lm.tools = registeredTools; }, 25);
            return { content: [new vscode.LanguageModelTextPart()] };
        });
        await openMigrationChat(uri, 'cassandra', 'discovery', undefined, false, refresh);
        expect(vscode.lm.invokeTool).toHaveBeenCalledWith('documentdb_migration_capabilities', {
            input: {}, toolInvocationToken: undefined
        });
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        const expectedTools = ['agent', 'documentdb_migration_bind', 'documentdb_migration_report', 'documentdb_migration_map'];
        expect(vscode.commands.executeCommand.mock.calls).toEqual([
            ['workbench.action.chat.open'],
            ['workbench.action.chat.newLocalChat'],
            ['_chat.voice.getCurrentSession'],
            ['workbench.action.chat.open', expect.objectContaining({
                mode: 'DocumentDB Migration', isPartialQuery: false,
                toolsInclude: expect.arrayContaining(expectedTools),
                query: expect.stringMatching(/^Start Discovery for my Azure DocumentDB migration[\s\S]+Application folder: "apps\/orders"\nSource database: Apache Cassandra \/ DataStax[\s\S]+continue on the current checkout/u)
            })]
        ]);
        const [project] = await listScopedProjects(root);
        const directory = path.join(root, '.documentdb-migrator', project.id);
        expect(await isPhaseComplete(directory, 'discovery')).toBe(false);
        await expect(openMigrationChat(uri, undefined, 'assessment')).rejects.toThrow('Complete discovery');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('does not send Discovery or create a project if the tool probe fails or the Local session is unavailable', async () => {
    jest.clearAllMocks();
    vscode.commands.executeCommand.mockReset();
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-chat-'));
    try {
        const uri = Uri.file(root);
        vscode.workspace.getWorkspaceFolder.mockReturnValue({ name: 'workspace', uri });
        vscode.lm.invokeTool.mockRejectedValueOnce(new Error('Tool blocked by your administrator'));
        await expect(openMigrationChat(uri)).rejects.toThrow('Tool blocked by your administrator');
        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        vscode.commands.getCommands.mockResolvedValue(['_chat.voice.getCurrentSession']);
        vscode.commands.executeCommand.mockImplementation((command: string) => command === '_chat.voice.getCurrentSession'
            ? 'agent-host-copilotcli:/chat' : undefined);
        await expect(openMigrationChat(uri)).rejects.toThrow('VS Code did not open a Local Chat session');
        expect(vscode.commands.executeCommand.mock.calls).toEqual([
            ['workbench.action.chat.open'], ['workbench.action.chat.newLocalChat'], ['_chat.voice.getCurrentSession']
        ]);
        expect(await readdir(root)).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each(['agent.enabled', 'extensionTools.enabled'])('honors disabled chat.%s without probing the tool', async setting => {
    vscode.workspace.getConfiguration.mockReturnValueOnce({ get: (name: string) => name === setting ? false : undefined });
    await expect(checkMigrationChatAvailability()).rejects.toThrow(`chat.${setting}`);
    expect(vscode.lm.invokeTool).not.toHaveBeenCalled();
});

test('rejects a stale VS Code tool catalog even when the capabilities probe succeeds', async () => {
    jest.useFakeTimers();
    try {
        vscode.lm.tools = [{ name: 'documentdb_migration_capabilities' }];
        const check = expect(checkMigrationChatAvailability()).rejects.toThrow(
            /documentdb_migration_bind, documentdb_migration_report.*Fully quit VS Code/u
        );
        await jest.advanceTimersByTimeAsync(3000);
        await check;
    } finally {
        jest.useRealTimers();
    }
});

test('ignores the Explorer selection list and repairs projects affected by the previous launcher', async () => {
    jest.clearAllMocks();
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-scope-'));
    try {
        const application = Uri.file(path.join(root, 'benchmark-platform', 'src'));
        const other = Uri.file(path.join(root, 'other'));
        await mkdir(application.fsPath, { recursive: true });
        await mkdir(other.fsPath);
        vscode.workspace.getWorkspaceFolder.mockReturnValue({ name: 'workspace', uri: Uri.file(root) });
        vscode.commands.getCommands.mockResolvedValue([]);
        vscode.commands.executeCommand.mockResolvedValue(undefined);
        const selected = [application, other];
        await openMigrationChat(application, selected);
        const [project] = await listScopedProjects(root);
        expect(project).toMatchObject({ applicationPath: 'benchmark-platform/src', source: 'auto' });

        const directory = path.join(root, '.documentdb-migrator', project.id);
        const manifest = path.join(directory, 'scope.json');
        const legacy = JSON.stringify({ ...project, source: selected.map(uri => ({ ...uri, path: uri.fsPath })) });
        const report = path.join(directory, 'discovery', `memory-${'a'.repeat(64)}.md`);
        await writeFile(manifest, legacy);
        await writeFile(report, 'Existing discovery notes');
        expect(await listScopedProjects(root)).toEqual([project]);
        expect(await readFile(manifest, 'utf8')).toBe(legacy);

        await openMigrationChat(application, selected);
        expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual(project);
        expect(await readFile(report, 'utf8')).toBe('Existing discovery notes');
        expect(await isPhaseComplete(directory, 'discovery')).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('creates all phases once and reuses the linked chat or attaches memory to a replacement', async () => {
    jest.clearAllMocks();
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-phase-'));
    try {
        const application = path.join(root, 'orders');
        await mkdir(application);
        const legacyName = `orders-${createHash('sha256').update('orders').digest('hex')}`;
        const previous = path.join(root, '.documentdb-migration', legacyName);
        const previousFile = `schema-${'b'.repeat(64)}.json`;
        await mkdir(previous, { recursive: true });
        await writeFile(path.join(previous, previousFile), '{}');
        const uri = Uri.file(application);
        const folder = { name: 'workspace', index: 0, uri: Uri.file(root) };
        vscode.workspace.getWorkspaceFolder.mockReturnValue(folder);
        vscode.workspace.workspaceFolders = [folder];
        vscode.commands.getCommands.mockResolvedValue(['_chat.voice.switchToSession']);
        const state = new Map<string, unknown>();
        const context = {
            subscriptions: [],
            workspaceState: { get: (key: string) => state.get(key), update: (key: string, value: unknown) => state.set(key, value) }
        } as unknown as import('vscode').ExtensionContext;
        vscode.lm.registerTool.mockClear();
        registerMigrationTools(context);
        const [, bindTool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_bind');
        const sessionResource = { scheme: 'vscode-chat-session', authority: 'local', path: '/chat' };
        const bind = async (phase: string) => JSON.parse((await bindTool.invoke({
            input: { phase, workspaceFolder: folder.name, applicationPath: 'orders' },
            toolInvocationToken: { sessionResource }
        }, { isCancellationRequested: false })).content[0].value);
        vscode.commands.executeCommand.mockClear();
        const { project, directory } = await openScopedProject(root, application, 'cassandra');
        expect(await readFile(path.join(directory, 'assessment', previousFile), 'utf8')).toBe('{}');
        expect(await readFile(path.join(previous, previousFile), 'utf8')).toBe('{}');
        expect(await listScopedProjects(root)).toEqual([project]);
        const memory = path.join(directory, 'discovery', `memory-${'a'.repeat(64)}.md`);
        await writeFile(memory, 'Synthetic discovery decisions');
        await expect(openMigrationChat(uri, undefined, 'assessment', context)).rejects.toThrow('Complete discovery');
        await expect(bind('assessment')).rejects.toThrow('Complete discovery');
        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        const finalReport = path.join(directory, 'discovery', `discovery-complete-${'b'.repeat(64)}.md`);
        await writeFile(finalReport, 'Synthetic completed discovery');
        await expect(openMigrationChat(uri, undefined, 'migration', context)).rejects.toThrow('Complete assessment');
        await openMigrationChat(uri, undefined, 'discovery', context);
        expect(vscode.commands.executeCommand.mock.calls).toEqual([
            ['markdown.showPreview', Uri.file(finalReport)]
        ]);
        vscode.commands.executeCommand.mockClear();
        await expect(bind('discovery')).resolves.toEqual({ historyLinked: true, migrationMap: { available: false } });
        await expect(bind('assessment')).resolves.toEqual({ historyLinked: true, migrationMap: { available: false } });
        for (const phase of phases) { expect((await stat(path.join(directory, phase))).isDirectory()).toBe(true); }
        const assessmentReport = path.join(directory, 'assessment', 'assessment-complete.md');
        await writeFile(assessmentReport, 'Synthetic completed assessment');
        vscode.commands.executeCommand.mockImplementation((command: string) => command === '_chat.voice.switchToSession');
        await openMigrationChat(uri, undefined, 'discovery', context);
        const resumedDiscovery = vscode.commands.executeCommand.mock.calls.slice();
        vscode.commands.executeCommand.mockClear();
        await openMigrationChat(uri, undefined, 'assessment', context);
        expect(vscode.commands.executeCommand.mock.calls).toEqual([
            ['workbench.action.chat.open'],
            ['_chat.voice.switchToSession', 'vscode-chat-session://local/chat'],
            ['workbench.action.chat.open', expect.objectContaining({
                mode: 'DocumentDB Migration',
                toolsInclude: expect.arrayContaining(['documentdb_migration_report'])
            })]
        ]);
        expect(resumedDiscovery).toEqual(vscode.commands.executeCommand.mock.calls);
        expect(vscode.commands.executeCommand.mock.lastCall[1]).not.toHaveProperty('query');
        vscode.commands.executeCommand.mockClear();
        vscode.commands.executeCommand.mockResolvedValue(false);
        await openMigrationChat(uri, undefined, 'assessment', context);
        expect(vscode.commands.executeCommand.mock.calls).toEqual([
            ['workbench.action.chat.open'],
            ['_chat.voice.switchToSession', 'vscode-chat-session://local/chat'],
            ['markdown.showPreview', Uri.file(assessmentReport)]
        ]);
        vscode.commands.executeCommand.mockClear();
        await openMigrationChat(uri, undefined, 'assessment', context, true);
        expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith('workbench.action.chat.open', expect.objectContaining({
            attachFiles: [Uri.file(finalReport), Uri.file(memory), Uri.file(assessmentReport)],
            isPartialQuery: false,
            toolsInclude: expect.arrayContaining(['documentdb_migration_report']),
            query: expect.stringContaining('Source databases: Reuse the confirmed sources in the attached Discovery report.')
        }));
        expect(await listScopedProjects(root)).toEqual([project]);
    } finally {
        vscode.workspace.workspaceFolders = undefined;
        await rm(root, { recursive: true, force: true });
    }
});

test('saves and reads map slices through the scoped tool and starts Migration from map metadata without attaching JSON', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-map-chat-'));
    try {
        const application = path.join(root, 'app');
        await mkdir(application);
        await writeFile(path.join(application, 'repository.ts'), 'synthetic repository');
        const folder = { name: 'workspace', uri: Uri.file(root) };
        vscode.workspace.workspaceFolders = [folder];
        vscode.workspace.getWorkspaceFolder.mockReturnValue(folder);
        vscode.commands.getCommands.mockResolvedValue([]);
        vscode.commands.executeCommand.mockReset().mockResolvedValue(undefined);
        const { directory } = await openScopedProject(root, application, 'cassandra');
        vscode.lm.registerTool.mockClear();
        registerMigrationTools({ subscriptions: [] } as unknown as import('vscode').ExtensionContext);
        const [, tool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_map');
        const invoke = async (input: object) => JSON.parse((await tool.invoke({
            input: { applicationPath: 'app', ...input }
        }, { isCancellationRequested: false })).content[0].value);
        const [, handoffTool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_handoff');
        const invokeHandoff = async (input: object) => JSON.parse((await handoffTool.invoke({
            input: { applicationPath: 'app', ...input }
        }, { isCancellationRequested: false })).content[0].value);
        const details = 'Observed source SDK behavior and synthetic parity evidence.\n'.repeat(300);
        const receipt = await invokeHandoff({
            phase: 'discovery', action: 'save', id: 'discovery-app', content: details, expectedRevision: null
        });
        expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThan(1024);
        expect(receipt.saved).toBe(true);
        expect(receipt).not.toHaveProperty('content');
        expect(await readFile(receipt.file, 'utf8')).toBe(details);
        expect(await invokeHandoff({ phase: 'discovery', action: 'list' })).toMatchObject({ ids: ['discovery-app'] });
        expect(await invokeHandoff({ phase: 'discovery', action: 'read', id: 'discovery-app' })).toMatchObject({
            content: details.slice(0, 2000), nextOffset: 2000
        });
        await expect(invokeHandoff({ phase: 'assessment', action: 'list' })).rejects.toThrow('Complete discovery');
        expect(await invoke({ phase: 'discovery', action: 'read' })).toMatchObject({ available: false });
        await expect(invoke({ phase: 'assessment', action: 'read' })).rejects.toThrow('Complete discovery');
        const map = {
            version: 1, coverage: 'Synthetic scoped evidence', gaps: [], entries: [{
                id: 'read-order', kind: 'persistence', module: 'app', source: 'cassandra', binding: 'shop.orders',
                files: [{ path: 'app/repository.ts', symbol: 'readOrder', role: 'edit' }],
                sourceOperation: 'Read by key', targetChange: 'Use the approved target filter.',
                callChain: [], dependsOn: [], configuration: [], preserve: ['Not found'],
                checks: ['Missing order returns null.'], gaps: []
            }]
        };
        await invoke({ phase: 'discovery', action: 'upsert', map, expectedRevision: null });
        await writeFile(path.join(directory, 'discovery', 'discovery-complete.md'), 'Discovery complete');
        expect(await invoke({ phase: 'assessment', action: 'read' })).toMatchObject({ phase: 'discovery', saveRevision: null });
        const saved = await invoke({ phase: 'assessment', action: 'save', map, expectedRevision: null });
        await writeFile(path.join(directory, 'assessment', 'assessment-complete.md'), 'Assessment complete');
        const read = await invoke({ phase: 'migration', action: 'read', ids: ['read-order'] });
        expect(read).toMatchObject({ available: true, revision: saved.revision, entries: [map.entries[0]] });
        expect(read.freshness).toEqual([{ path: 'app/repository.ts', status: 'unchanged', affectedIds: ['read-order'] }]);
        const [, bindTool] = vscode.lm.registerTool.mock.calls.find(([id]: [string]) => id === 'documentdb_migration_bind');
        const bound = JSON.parse((await bindTool.invoke({
            input: { phase: 'migration', applicationPath: 'app' }
        }, { isCancellationRequested: false })).content[0].value);
        expect(bound.migrationMap).toMatchObject({ available: true, revision: saved.revision, phase: 'assessment', entryCount: 1 });
        await expect(invoke({ phase: 'migration', action: 'save', map, expectedRevision: saved.revision })).rejects.toThrow('Save only');
        await openMigrationChat(Uri.file(application), undefined, 'migration', undefined, true);
        const launch = vscode.commands.executeCommand.mock.lastCall[1];
        expect(launch.query).toContain(`Migration map: assessment, revision ${saved.revision}, 1 entries.`);
        expect(launch.toolsInclude).toContain('documentdb_migration_map');
        expect(launch.toolsInclude).toContain('documentdb_migration_handoff');
        expect(launch.query).toContain('return only a receipt under 1500 characters');
        expect(launch.attachFiles.every((file: { fsPath: string }) => file.fsPath.endsWith('.md'))).toBe(true);
        expect(launch.attachFiles.some((file: { fsPath: string }) => path.basename(file.fsPath).startsWith('handoff-'))).toBe(false);
    } finally {
        vscode.workspace.workspaceFolders = undefined;
        await rm(root, { recursive: true, force: true });
    }
});

