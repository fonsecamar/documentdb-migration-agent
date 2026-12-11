import { open, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Logger } from '../utils/logger';

const maxFileBytes = 256 * 1024;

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

export function workspaceFolder(name?: string): vscode.WorkspaceFolder {
    if (!vscode.workspace.isTrusted) {
        throw new Error('Migration tools require a trusted workspace.');
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => name === undefined || folder.name === name);
    if (folders.length !== 1 || folders[0].uri.scheme !== 'file') {
        throw new Error('Select exactly one local workspace folder; supply its Explorer name for a multi-root workspace.');
    }
    return folders[0];
}

export function within(root: string, candidate: string): string {
    const relative = path.relative(root, candidate);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('Migration input or output must be inside the selected workspace folder.');
    }
    return relative;
}

export async function readToolFile(root: string, candidate: string, token: vscode.CancellationToken): Promise<string> {
    if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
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

export function registerMigrationTool<T>(
    context: vscode.ExtensionContext, name: string,
    invoke: (input: T, token: vscode.CancellationToken, chatToken: vscode.ChatParticipantToolToken | undefined) => Promise<object> | object
): void {
    context.subscriptions.push(vscode.lm.registerTool<T>(name, {
        async invoke(options, token) {
            try {
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(JSON.stringify(await invoke(options.input, token, options.toolInvocationToken)))
                ]);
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
