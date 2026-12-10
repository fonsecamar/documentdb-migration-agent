import { startWorkspaceMigration } from '../workspaceMigration';

const vscode = jest.requireMock<{
    workspace: { workspaceFolders: { name: string; uri: { scheme: string } }[] };
    window: Record<'showQuickPick' | 'showOpenDialog', jest.Mock>;
    commands: { executeCommand: jest.Mock };
}>('vscode');

beforeEach(() => {
    jest.clearAllMocks();
    vscode.workspace.workspaceFolders = [{ name: 'application', uri: { scheme: 'file' } }];
});

function select(label: string) {
    vscode.window.showQuickPick.mockImplementationOnce((items: { label: string }[]) =>
        items.find(item => item.label === label));
}

test.each([
    ['Discover automatically', 'auto'],
    ['Apache Cassandra / DataStax', 'cassandra']
])('starts %s in Chat without an offline metadata file', async (label, source) => {
    select(label);
    await startWorkspaceMigration();
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('documentdb-migrator.migrateFolder', undefined, source);
    expect(vscode.window.showOpenDialog).not.toHaveBeenCalled();
});

test('only offers agentic migration flows', async () => {
    vscode.window.showQuickPick.mockResolvedValueOnce(undefined);
    await startWorkspaceMigration();
    expect(vscode.window.showQuickPick.mock.calls[0][0]).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: 'auto' }), expect.objectContaining({ source: 'cassandra' })]));
    expect(vscode.window.showQuickPick.mock.calls[0][0]).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ source: 'classic' })]));
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
});
