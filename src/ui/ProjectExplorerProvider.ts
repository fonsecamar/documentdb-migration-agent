import * as path from 'node:path';
import * as vscode from 'vscode';
import { isPhaseComplete, listScopedProjects, Phase, phaseFiles, phases, projectRoot, ScopedProject, sourceBlockReason } from '../migration/projectStorage';

type Scope = { workspace: vscode.WorkspaceFolder; project: ScopedProject; phase?: Phase };

export class ProjectTreeItem extends vscode.TreeItem {
    constructor(label: string, state: vscode.TreeItemCollapsibleState, readonly scope?: Scope) {
        super(label, state);
    }
}

export class ProjectExplorerProvider implements vscode.TreeDataProvider<ProjectTreeItem>, vscode.Disposable {
    private readonly changes = new vscode.EventEmitter<ProjectTreeItem | void>();
    readonly onDidChangeTreeData = this.changes.event;
    refresh(): void { this.changes.fire(); }
    dispose(): void { this.changes.dispose(); }
    getTreeItem(item: ProjectTreeItem): ProjectTreeItem { return item; }

    async openPhaseChat(item: ProjectTreeItem, fresh = false): Promise<void> {
        const scope = item?.scope;
        if (!scope?.phase) { throw new Error('Select a phase in the DocumentDB Migration Explorer.'); }
        await vscode.commands.executeCommand('documentdb-migrator.migrateFolder',
            this.application(scope), scope.project.source, scope.phase, fresh);
    }

    async getChildren(item?: ProjectTreeItem): Promise<ProjectTreeItem[]> {
        if (!item) {
            const projects = await Promise.all((vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
                .map(async workspace => (await listScopedProjects(workspace.uri.fsPath)).map(project => {
                    const root = new ProjectTreeItem(project.applicationPath === '.' ? workspace.name : project.applicationPath,
                        vscode.TreeItemCollapsibleState.Expanded, { workspace, project });
                    root.id = `${workspace.uri.toString()}:${project.id}`;
                    root.description = workspace.name;
                    root.iconPath = new vscode.ThemeIcon('root-folder');
                    return root;
                })));
            return projects.flat();
        }
        const scope = item.scope;
        if (!scope) { return []; }
        const directory = path.join(scope.workspace.uri.fsPath, projectRoot, scope.project.id);
        if (scope.phase) {
            return (await phaseFiles(directory, scope.phase)).map(file => {
                const name = path.basename(file).replace(/^(schema-current-)([a-f0-9]{8})[a-f0-9]{56}(?=\.)/u, '$1$2')
                    .replace(/-[a-f0-9]{64}(?=\.)/u, '');
                const artifact = new ProjectTreeItem(name, vscode.TreeItemCollapsibleState.None);
                artifact.id = file;
                artifact.tooltip = file;
                artifact.iconPath = new vscode.ThemeIcon('file-text');
                artifact.command = { command: file.endsWith('.md') ? 'markdown.showPreview' : 'vscode.open',
                    title: 'Open migration artifact', arguments: [vscode.Uri.file(file)] };
                return artifact;
            });
        }
        const completed = await Promise.all(phases.map(phase => isPhaseComplete(directory, phase)));
        return phases.map((phase, index) => {
            const label = phase[0].toUpperCase() + phase.slice(1);
            const sourceBlock = completed[0] ? sourceBlockReason(scope.project, phase) : undefined;
            const available = !sourceBlock && completed.slice(0, index).every(Boolean);
            const node = new ProjectTreeItem(label, vscode.TreeItemCollapsibleState.Collapsed, { ...scope, phase });
            node.id = `${item.id}:${phase}`;
            node.iconPath = new vscode.ThemeIcon(!available ? 'lock' : completed[index] ? 'check' : 'comment-discussion');
            node.description = sourceBlock ?? (!available ? 'Locked' : completed[index] ? 'Complete' : 'Ready');
            node.tooltip = sourceBlock ? `${sourceBlock}. Review the Discovery report.`
                : !available ? 'Complete the previous migration steps first.' : `Open ${label} in Chat`;
            if (available) {
                node.contextValue = 'migrationPhaseAvailable';
                node.command = { command: 'documentdb-migrator.migrateFolder', title: `Open ${label}`,
                    arguments: [this.application(scope), scope.project.source, phase] };
            }
            return node;
        });
    }

    private application({ workspace, project }: Scope): vscode.Uri {
        return vscode.Uri.joinPath(workspace.uri, ...project.applicationPath.split('/'));
    }
}
