import * as vscode from 'vscode';
import { registerMigrationTools } from './migration/chatTools';
import { openMigrationChat } from './migration/migrationChat';
import { isPhase, Phase, projectRoot } from './migration/projectStorage';
import { startWorkspaceMigration } from './migration/workspaceMigration';
import { ProjectExplorerProvider, ProjectTreeItem } from './ui/ProjectExplorerProvider';
import { Logger } from './utils/logger';

export function activate(context: vscode.ExtensionContext): void {
    const viewId = 'documentdb-migrator.projectExplorer';
    const explorer = new ProjectExplorerProvider();
    const tree = vscode.window.createTreeView(viewId, { treeDataProvider: explorer });
    const openExplorer = async () => {
        await vscode.commands.executeCommand('setContext', 'documentdbMigration.explorerEnabled', true);
        await vscode.commands.executeCommand(`${viewId}.focus`);
    };
    const run = async (action: () => Promise<void>) => {
        try {
            await action();
        } catch (error) {
            Logger.getInstance().error('Failed to open migration', error);
            await vscode.window.showErrorMessage(`Failed to open migration: ${error instanceof Error ? error.message : String(error)}`);
        }
    };
    const artifacts = vscode.workspace.createFileSystemWatcher(`**/${projectRoot}/**`);
    let pendingRefresh: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => explorer.refresh();
    const refreshArtifacts = () => {
        clearTimeout(pendingRefresh);
        pendingRefresh = setTimeout(refresh, 150);
    };
    context.subscriptions.push(explorer, tree, artifacts, artifacts.onDidCreate(refreshArtifacts),
        artifacts.onDidChange(refreshArtifacts), artifacts.onDidDelete(refreshArtifacts),
        new vscode.Disposable(() => clearTimeout(pendingRefresh)),
        vscode.workspace.onDidChangeWorkspaceFolders(refresh),
        vscode.commands.registerCommand('documentdb-migrator.openMigrationExplorer', openExplorer),
        vscode.commands.registerCommand('documentdb-migrator.refreshProjects', refresh),
        vscode.commands.registerCommand('documentdb-migrator.createProject', () => run(startWorkspaceMigration)),
        vscode.commands.registerCommand('documentdb-migrator.openPhaseChat', (item: ProjectTreeItem) => run(() => explorer.openPhaseChat(item))),
        vscode.commands.registerCommand('documentdb-migrator.newPhaseChat', (item: ProjectTreeItem) => run(() => explorer.openPhaseChat(item, true))),
        vscode.commands.registerCommand('documentdb-migrator.migrateFolder',
            (uri?: vscode.Uri, sourceOrSelection?: string | readonly vscode.Uri[], phase?: Phase, fresh?: boolean) => run(async () => {
                if (phase !== undefined && !isPhase(phase)) { throw new Error('Invalid migration phase.'); }
                if (!tree.visible) { await openExplorer(); }
                await openMigrationChat(uri, sourceOrSelection, phase, context, fresh === true, refresh);
            })));
    registerMigrationTools(context, refresh);
}
