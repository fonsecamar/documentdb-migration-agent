/**
 * Jest setup file to mock VS Code API
 */

// Mock VS Code API
const vscode = {
  window: {
    createOutputChannel: jest.fn(() => ({
      appendLine: jest.fn(),
      show: jest.fn(),
      dispose: jest.fn()
    })),
    showInformationMessage: jest.fn(),
    showWarningMessage: jest.fn(),
    showErrorMessage: jest.fn(),
    showInputBox: jest.fn(),
    showOpenDialog: jest.fn(),
    showQuickPick: jest.fn(),
    showWorkspaceFolderPick: jest.fn(),
    withProgress: jest.fn()
  },
  workspace: {
    workspaceFolders: [],
    isTrusted: true,
    getConfiguration: jest.fn(() => ({
      get: jest.fn(),
      update: jest.fn()
    }))
  },
  commands: {
    registerCommand: jest.fn(() => ({ dispose: jest.fn() })),
    executeCommand: jest.fn()
  },
  ConfigurationTarget: {
    Global: 1,
    Workspace: 2,
    WorkspaceFolder: 3
  },
  ProgressLocation: { Notification: 15 },
  Uri: {
    parse: jest.fn((str: string) => ({ fsPath: str }))
  },
  env: {
    openExternal: jest.fn()
  }
};

// Mock the vscode module
jest.mock('vscode', () => vscode, { virtual: true });
