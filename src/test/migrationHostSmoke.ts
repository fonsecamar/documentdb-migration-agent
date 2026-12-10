import { strict as assert } from 'node:assert';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkMigrationChatAvailability } from '../migration/migrationChat';
import { isPhaseComplete, openScopedProject, projectRoot } from '../migration/projectStorage';

const extensionId = 'DocumentDB.documentdb-schema-migrator';

async function invoke(name: string, input: object): Promise<unknown> {
    const result = await vscode.lm.invokeTool(`documentdb_migration_${name}`, { input, toolInvocationToken: undefined });
    const first = result.content[0];
    assert.ok(first instanceof vscode.LanguageModelTextPart);
    return JSON.parse(first.value);
}

export async function run(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder && folder.name.startsWith('documentdb-smoke-'), 'Use a disposable documentdb-smoke-* workspace.');
    const files = {
        'node/package.json': '{"dependencies":{"@azure/cosmos":"^4","cassandra-driver":"^4"}}',
        'python/requirements.txt': 'azure-cosmos==4.9.0',
        'csharp/Shop.csproj': '<Project><ItemGroup><PackageReference Include="Microsoft.Azure.Cosmos" Version="3.0" /></ItemGroup></Project>',
        'java/pom.xml': '<project><dependencies><dependency><artifactId>azure-cosmos</artifactId></dependency></dependencies></project>'
    };
    for (const [file, contents] of Object.entries(files)) {
        const destination = path.join(folder.uri.fsPath, file);
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, contents, { flag: 'wx' });
    }

    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension);
    assert.equal(extension.isActive, false, 'Opening a workspace must not activate the migration extension.');
    assert.ok(!(await readdir(folder.uri.fsPath)).includes(projectRoot));
    await vscode.commands.executeCommand('documentdb-migrator.openMigrationExplorer');
    const viewId = 'documentdb-migrator.projectExplorer';
    const contributions = extension.packageJSON.contributes;
    assert.ok(contributions.views.explorer.some((view: { id: string }) => view.id === viewId));
    assert.equal(contributions.viewsContainers?.activitybar?.some((container: { id: string }) =>
        container.id === 'documentdb-migrator') ?? false, false);
    const capabilities = await invoke('capabilities', {});
    assert.ok(extension.isActive);
    const commands = await vscode.commands.getCommands();
    assert.ok(!commands.includes('documentdb-migrator.convertToDocumentDB'));
    assert.ok(commands.includes('documentdb-migrator.createProject'));
    assert.ok(commands.includes('documentdb-migrator.migrateFolder'));
    assert.ok(!commands.includes('documentdb-migrator.recoverDiscovery'));
    assert.ok(commands.includes('workbench.action.chat.newLocalChat'));
    await checkMigrationChatAvailability();
    await vscode.commands.executeCommand(`${viewId}.focus`);
    const workspaceEntries = (await readdir(folder.uri.fsPath)).sort();
    assert.ok(!workspaceEntries.includes(projectRoot), 'Opening the Explorer alone must not create migration storage.');
    await vscode.commands.executeCommand('documentdb-migrator.refreshProjects');
    await vscode.commands.executeCommand('documentdb-migrator.refreshProjects');
    assert.deepEqual((await readdir(folder.uri.fsPath)).sort(), workspaceEntries,
        'Refreshing the migration Explorer must not create workspace files or directories.');
    const chat = vscode.workspace.getConfiguration('chat');
    const extensionToolsSetting = 'extensionTools.enabled';
    const previous = chat.inspect<boolean>(extensionToolsSetting)?.workspaceValue;
    try {
        await chat.update(extensionToolsSetting, false, vscode.ConfigurationTarget.Workspace);
        await assert.rejects(checkMigrationChatAvailability(), /chat\.extensionTools\.enabled/u);
        await chat.update(extensionToolsSetting, true, vscode.ConfigurationTarget.Workspace);
        await checkMigrationChatAvailability();
    } finally {
        await chat.update(extensionToolsSetting, previous, vscode.ConfigurationTarget.Workspace);
    }
    assert.ok(!(await readdir(folder.uri.fsPath)).includes(projectRoot),
        'Probing available Chat tools must not create migration storage.');
    assert.match(JSON.stringify(capabilities), /"dataTransfer":false/u);
    const connected = JSON.stringify(capabilities).includes('"schema":"connected"');
    assert.equal(vscode.lm.tools.some(tool => tool.name === 'documentdb_migration_schema'), connected);
    const edition = process.env.DOCUMENTDB_SMOKE_EDITION;
    if (edition === 'public' || edition === 'private') {
        assert.equal(connected, edition === 'private');
        const contributed = await Promise.all(contributions.chatAgents.map(async ({ path: file }: { path: string }) =>
            readFile(path.join(extension.extensionPath, file), 'utf8')));
        const names: string[] = contributed.map((prompt: string) => {
            const name = prompt.match(/^name: (.*)$/mu)?.[1];
            assert.ok(name);
            return name;
        });
        const coordinator = contributed[names.indexOf('DocumentDB Migration')];
        const allowlist: string = coordinator.match(/^agents: \[(.*)\]$/mu)?.[1] ?? '';
        assert.ok(names.includes('DocumentDB Target'));
        const routes = capabilities as { sources: { agent: string }[] };
        for (const { agent } of routes.sources) {
            assert.ok(names.includes(agent), `Missing contributed source agent: ${agent}`);
            assert.ok(allowlist.includes(`'${agent}'`), `Source agent is not accessible to the coordinator: ${agent}`);
        }
        assert.equal(names.includes('DocumentDB Cosmos NoSQL Source'), connected);
        assert.equal(allowlist.includes("'DocumentDB Cosmos NoSQL Source'"), connected);
        assert.equal(commands.includes('documentdb-migrator.storeCosmosManagementSecret'), connected);
        const packaged = await readdir(extension.extensionPath);
        assert.ok(!packaged.includes('node_modules'), 'Bundled VSIX must not need node_modules.');
        const runtime = path.join(extension.extensionPath, 'out');
        assert.ok(await readFile(path.join(runtime, 'THIRD-PARTY-NOTICES.txt'), 'utf8'));
        if (connected) {
            assert.ok(await readFile(path.join(runtime, 'migration', 'sources', 'private', 'cosmos-guidance.md'), 'utf8'));
        }
    }
    if (connected) {
        const inventory = JSON.stringify(await invoke('inventory', { source: 'cosmos-nosql' }));
        for (const file of Object.keys(files)) {
            assert.ok(inventory.includes(file), `Expected manifest detection for ${file}: ${inventory}`);
        }
    }
    const scoped = JSON.stringify(await invoke('inventory', { source: 'auto', applicationPath: 'node' }));
    assert.ok(scoped.includes('node/package.json'));
    assert.ok(!scoped.includes('python/requirements.txt'));
    assert.ok(scoped.includes('cassandra-driver'));
    assert.equal(scoped.includes('@azure/cosmos'), connected);
    assert.match(JSON.stringify(await invoke('code_protection', { applicationPath: 'node' })), /"needsReview":true/u);
    if (connected) {
        await assert.rejects(invoke('schema', { source: 'cosmos-nosql', accountId: 'https://example.invalid' }), /resource ID/u);
    }
    const reportInput = { applicationPath: 'node', kind: 'discovery', report: 'Synthetic discovery.' };
    await assert.rejects(invoke('report', reportInput), /Send a message/u);
    await assert.rejects(invoke('bind', { applicationPath: 'node', phase: 'discovery' }), /Send a message/u);
    assert.ok(!(await readdir(folder.uri.fsPath)).includes(projectRoot));
    const project = await openScopedProject(folder.uri.fsPath, path.join(folder.uri.fsPath, 'node'));
    await assert.rejects(invoke('report', { ...reportInput, kind: 'memory', phase: 'discovery', complete: true }), /Only a final/u);
    const report = await invoke('report', reportInput);
    assert.match(JSON.stringify(report), /\.documentdb-migrator.+node-.+discovery/u);
    assert.equal(await isPhaseComplete(project.directory, 'discovery'), false);
    await invoke('report', { ...reportInput, complete: true });
    assert.equal(await isPhaseComplete(project.directory, 'discovery'), true);
    assert.equal(await isPhaseComplete(project.directory, 'assessment'), false);
    const storage = path.join(folder.uri.fsPath, '.documentdb-migrator');
    const scope = (await readdir(storage)).find(name => name.startsWith('node-'));
    assert.ok(scope);
    assert.deepEqual((await readdir(path.join(storage, scope))).sort(), ['assessment', 'discovery', 'migration', 'scope.json']);
    assert.ok(commands.includes('documentdb-migrator.manageChatModels'));
    console.log('DocumentDB migration Extension Host smoke passed.');
}
