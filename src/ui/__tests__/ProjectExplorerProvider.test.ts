import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { openScopedProject, savePhaseReport } from '../../migration/projectStorage';
import { ProjectExplorerProvider } from '../ProjectExplorerProvider';

jest.mock('vscode', () => ({
    EventEmitter: class { fire() {} },
    TreeItem: class { constructor(readonly label: string) {} },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {},
    Uri: {
        file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
        joinPath: (uri: { fsPath: string }, ...parts: string[]) => ({ ...uri, fsPath: path.join(uri.fsPath, ...parts) })
    },
    workspace: {},
    window: { createOutputChannel: () => ({ appendLine: jest.fn() }) },
    commands: { registerCommand: jest.fn(), executeCommand: jest.fn() }
}));

test('exposes chat actions on unlocked phases and keeps only artifacts under expanded phases', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-tree-'));
    const host = jest.requireMock('vscode');
    host.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'workspace' }];
    try {
        const app = path.join(root, 'apps', 'orders');
        await mkdir(app, { recursive: true });
        const { directory } = await openScopedProject(root, app, 'auto');
        const provider = new ProjectExplorerProvider();
        const [project] = await provider.getChildren();
        const [, locked] = await provider.getChildren(project);
        expect(locked.contextValue).not.toBe('migrationPhaseAvailable');
        expect(locked.command).toBeUndefined();

        await writeFile(path.join(directory, 'discovery', `discovery-complete-${'1'.repeat(64)}.md`), 'Discovery report');
        const [discovery, assessment, migration] = await provider.getChildren(project);
        expect(assessment.contextValue).toBe('migrationPhaseAvailable');
        expect(migration.contextValue).not.toBe('migrationPhaseAvailable');
        expect(await provider.getChildren(discovery)).toEqual([
            expect.objectContaining({ label: 'discovery-complete.md', command: expect.objectContaining({ command: 'markdown.showPreview' }) })
        ]);
        expect(await provider.getChildren(assessment)).toEqual([]);

        for (const fresh of [false, true]) {
            await provider.openPhaseChat(assessment, fresh);
            expect(host.commands.executeCommand).toHaveBeenLastCalledWith(
                'documentdb-migrator.migrateFolder', vscode.Uri.file(app), 'auto', 'assessment', fresh);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each([
    { sources: [], description: 'No supported source found', available: false },
    { sources: ['cassandra'], description: 'Ready', available: true }
])('uses confirmed sources $sources to gate Assessment and keeps Discovery visible', async ({ sources, description, available }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'documentdb-source-tree-'));
    const host = jest.requireMock('vscode');
    host.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'workspace' }];
    try {
        const { directory } = await openScopedProject(root, root);
        await savePhaseReport(directory, 'discovery', 'discovery', 'Unsupported database stays out of scope.', true, sources);
        const provider = new ProjectExplorerProvider();
        const [project] = await provider.getChildren();
        const [discovery, assessment, migration] = await provider.getChildren(project);
        expect(discovery.description).toBe('Complete');
        expect(await provider.getChildren(discovery)).toEqual([
            expect.objectContaining({ label: 'discovery-complete.md' })
        ]);
        expect(assessment.description).toBe(description);
        expect(Boolean(assessment.command)).toBe(available);
        expect(migration.command).toBeUndefined();
        expect(migration.description).toBe(available ? 'Locked' : description);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
