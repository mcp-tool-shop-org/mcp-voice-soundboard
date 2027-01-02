import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  Uri,
  window,
  workspace,
  commands,
  createMockSecretStorage,
  __mocks,
} from 'vscode';

vi.mock('../mcp/lifecycle.js', () => ({
  startServer: vi.fn().mockResolvedValue({}),
  stopServer: vi.fn().mockResolvedValue(undefined),
  isConnected: vi.fn().mockReturnValue(false),
}));

vi.mock('../setup.js', () => ({
  ensureBackendReady: vi.fn().mockResolvedValue({ backend: 'mock', ready: true }),
  collectBackendDiagnostics: vi.fn().mockResolvedValue({
    workspaceTrusted: true,
    backend: 'mock',
    hasApiKey: false,
    pythonResolved: null,
    pythonVersion: null,
    kokoroInstalled: null,
  }),
}));

vi.mock('../mcp/client.js', () => ({
  getStatus: vi.fn().mockResolvedValue({
    voices: [{ id: 'bm_george', name: 'George', gender: 'male', accent: 'British', style: 'warm', language: 'en-GB' }],
    presets: [{ name: 'narrator', voice: 'bm_george', speed: 0.95, description: 'Calm narration' }],
    defaultVoice: 'bm_george',
    backend: { type: 'mock', ready: true },
  }),
  speak: vi.fn(),
  dialogue: vi.fn(),
  interrupt: vi.fn().mockResolvedValue({ interrupted: true, reason: 'manual' }),
}));

import { activate, formatStatusBarState } from '../extension.js';
import { startServer } from '../mcp/lifecycle.js';
import { ensureBackendReady } from '../setup.js';

const PKG_ROOT = join(__dirname, '..', '..');

describe('extension manifest contracts & activation', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf-8'));

  beforeEach(() => {
    vi.clearAllMocks();
    __mocks.trustEmitter.dispose();
    __mocks.configChangeEmitter.dispose();
    (workspace as { isTrusted: boolean }).isTrusted = true;
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        const defaults: Record<string, unknown> = {
          defaultVoice: 'bm_george',
          speed: 1.0,
          backend: 'mock',
          autoStart: true,
          format: 'wav',
          cleanMarkdownAndComments: true,
          openaiApiKey: '',
          pythonPath: '',
        };
        return defaults[key] ?? defaultValue;
      }),
      update: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn(() => ({})),
    } as never);
  });

  it('declares Workspace Trust limited capability and editor/context Speak Selection menu', () => {
    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe('limited');
    expect(pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations).toContain(
      'voiceSoundboard.pythonPath',
    );
    expect(pkg.contributes?.menus?.['editor/context']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: 'voiceSoundboard.speakSelection',
          when: 'editorHasSelection',
        }),
      ]),
    );
  });

  it('ships media/webview/styles.css and media/webview/main.js outside .vscodeignore exclusions', () => {
    expect(existsSync(join(PKG_ROOT, 'media', 'webview', 'styles.css'))).toBe(true);
    expect(existsSync(join(PKG_ROOT, 'media', 'webview', 'main.js'))).toBe(true);
    const vscodeignore = readFileSync(join(PKG_ROOT, '.vscodeignore'), 'utf-8');
    expect(vscodeignore).not.toMatch(/^media\//m);
  });

  it('registers 100% of package.json contributed commands on activation', async () => {
    const secrets = createMockSecretStorage();
    const context = {
      extensionUri: Uri.file(PKG_ROOT),
      subscriptions: [] as unknown[],
      secrets,
    };

    await activate(context as never);

    const registeredIds = new Set(
      vi.mocked(commands.registerCommand).mock.calls.map(([id]) => id),
    );
    const contributedIds: string[] = pkg.contributes.commands.map(
      (c: { command: string }) => c.command,
    );

    expect(contributedIds.length).toBeGreaterThanOrEqual(10);
    for (const cmdId of contributedIds) {
      expect(registeredIds.has(cmdId), `Missing registerCommand for ${cmdId}`).toBe(true);
    }
  });

  it('configures Status Bar with Quick Menu command and WCAG accessibilityInformation', async () => {
    const createdItem = {
      text: '',
      tooltip: '',
      command: '',
      accessibilityInformation: undefined as { label: string; role?: string } | undefined,
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
    };
    vi.mocked(window.createStatusBarItem).mockReturnValueOnce(createdItem as never);

    const context = {
      extensionUri: Uri.file(PKG_ROOT),
      subscriptions: [] as unknown[],
      secrets: createMockSecretStorage(),
    };

    await activate(context as never);

    expect(createdItem.command).toBe('voiceSoundboard.showQuickMenu');
    expect(createdItem.accessibilityInformation).toEqual(
      expect.objectContaining({
        role: 'status',
        label: expect.stringContaining('Voice Soundboard: Ready'),
      }),
    );

    const presetLabel = formatStatusBarState('ready', 'George (bm_george)', 'narrator');
    expect(presetLabel.accessibilityLabel).toContain('George (bm_george)');
    expect(presetLabel.accessibilityLabel).toContain('preset narrator');
  });

  it('blocks auto-start subprocesses in untrusted workspaces and connects when trust is granted', async () => {
    (workspace as { isTrusted: boolean }).isTrusted = false;

    const createdItem = {
      text: '',
      tooltip: '',
      command: '',
      accessibilityInformation: undefined as { label: string; role?: string } | undefined,
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
    };
    vi.mocked(window.createStatusBarItem).mockReturnValueOnce(createdItem as never);

    const context = {
      extensionUri: Uri.file(PKG_ROOT),
      subscriptions: [] as unknown[],
      secrets: createMockSecretStorage(),
    };

    await activate(context as never);

    expect(ensureBackendReady).not.toHaveBeenCalled();
    expect(startServer).not.toHaveBeenCalled();
    expect(createdItem.accessibilityInformation?.label).toContain('untrusted workspace');

    // Grant Workspace Trust -> auto-connects cleanly
    (workspace as { isTrusted: boolean }).isTrusted = true;
    __mocks.trustEmitter.fire();
    await new Promise((r) => setTimeout(r, 10));

    expect(ensureBackendReady).toHaveBeenCalledTimes(1);
    expect(startServer).toHaveBeenCalledTimes(1);
  });

  it('migrates legacy plaintext openaiApiKey from settings.json into SecretStorage on activation', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key === 'openaiApiKey' ? 'sk-legacy-plain' : key === 'autoStart' ? false : defaultValue,
      ),
      update: updateMock,
      inspect: vi.fn((key: string) =>
        key === 'openaiApiKey' ? { globalValue: 'sk-legacy-plain' } : {},
      ),
    } as never);

    const secrets = createMockSecretStorage();
    const context = {
      extensionUri: Uri.file(PKG_ROOT),
      subscriptions: [] as unknown[],
      secrets,
    };

    await activate(context as never);

    expect(secrets.store).toHaveBeenCalledWith('voiceSoundboard.openaiApiKey', 'sk-legacy-plain');
    expect(updateMock).toHaveBeenCalledWith('openaiApiKey', undefined, 1);
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('Migrated your Cloud API key'),
    );
  });
});
