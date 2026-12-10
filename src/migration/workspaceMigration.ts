import * as vscode from 'vscode';
import { migrationRegistry } from './catalog';

export async function startWorkspaceMigration(): Promise<void> {
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file')) {
        throw new Error('Open a trusted local application folder to start a migration.');
    }
    const sources = migrationRegistry.capabilities().sources.map(source => ({
        label: source.label, description: 'Schema and application migration in Chat', source: source.id
    }));
    const selection = await vscode.window.showQuickPick([
        { label: 'Discover automatically', description: 'Detect languages and databases in Chat', source: 'auto' },
        ...sources
    ], { placeHolder: 'Select the migration workflow' });
    if (!selection) { return; }
    await vscode.commands.executeCommand('documentdb-migrator.migrateFolder', undefined, selection.source);
}
