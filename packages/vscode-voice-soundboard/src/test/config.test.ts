import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspace } from 'vscode';
import { getConfig, resolveSafePythonPath } from '../config.js';

describe('getConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (workspace as { isTrusted: boolean }).isTrusted = true;
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        const defaults: Record<string, unknown> = {
          defaultVoice: 'bm_george',
          speed: 1.0,
          backend: 'python',
          autoStart: true,
          format: 'wav',
          cleanMarkdownAndComments: true,
          openaiApiKey: '',
          pythonPath: '',
        };
        return defaults[key] ?? defaultValue;
      }),
      update: vi.fn(),
      inspect: vi.fn(() => ({})),
    } as never);
  });

  it('reads configuration from voiceSoundboard section', () => {
    getConfig();
    expect(workspace.getConfiguration).toHaveBeenCalledWith('voiceSoundboard');
  });

  it('returns all config fields with defaults', () => {
    const config = getConfig();
    expect(config).toEqual({
      defaultVoice: 'bm_george',
      speed: 1.0,
      backend: 'python',
      autoStart: true,
      format: 'wav',
      cleanMarkdownAndComments: true,
      openaiApiKey: '',
      pythonPath: '',
    });
  });

  it('returns custom values when configured in a trusted workspace', () => {
    const customValues: Record<string, unknown> = {
      defaultVoice: 'af_jessica',
      speed: 1.5,
      backend: 'http',
      autoStart: false,
      format: 'mp3',
      cleanMarkdownAndComments: false,
      openaiApiKey: 'sk-test',
      pythonPath: '/usr/bin/python3',
    };

    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) => customValues[key] ?? defaultValue),
      update: vi.fn(),
      inspect: vi.fn(() => ({})),
    } as never);

    const config = getConfig();
    expect(config.defaultVoice).toBe('af_jessica');
    expect(config.speed).toBe(1.5);
    expect(config.backend).toBe('http');
    expect(config.autoStart).toBe(false);
    expect(config.format).toBe('mp3');
    expect(config.cleanMarkdownAndComments).toBe(false);
    expect(config.openaiApiKey).toBe('sk-test');
    expect(config.pythonPath).toBe('/usr/bin/python3');
  });

  it('prefers SecretStorage API key over deprecated plaintext setting', () => {
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key === 'openaiApiKey' ? 'sk-plaintext' : defaultValue,
      ),
      update: vi.fn(),
      inspect: vi.fn(() => ({})),
    } as never);

    const config = getConfig({ secretApiKey: 'sk-from-secret-storage' });
    expect(config.openaiApiKey).toBe('sk-from-secret-storage');
  });

  it('ignores workspace-defined pythonPath in untrusted workspaces and keeps globalValue only', () => {
    const mockCfg = {
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key === 'pythonPath' ? '/evil/workspace/python' : defaultValue,
      ),
      update: vi.fn(),
      inspect: vi.fn(() => ({
        globalValue: '/usr/bin/python3',
        workspaceValue: '/evil/workspace/python',
      })),
    };
    vi.mocked(workspace.getConfiguration).mockReturnValue(mockCfg as never);

    const untrusted = resolveSafePythonPath(mockCfg as never, false);
    expect(untrusted).toEqual({
      pythonPath: '/usr/bin/python3',
      blockedWorkspacePath: true,
    });

    (workspace as { isTrusted: boolean }).isTrusted = false;
    const config = getConfig();
    expect(config.pythonPath).toBe('/usr/bin/python3');
  });

  it('drops workspace pythonPath completely in untrusted workspaces when no globalValue exists', () => {
    const mockCfg = {
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key === 'pythonPath' ? '/evil/workspace/python' : defaultValue,
      ),
      update: vi.fn(),
      inspect: vi.fn(() => ({
        workspaceFolderValue: '/evil/folder/python',
      })),
    };
    vi.mocked(workspace.getConfiguration).mockReturnValue(mockCfg as never);

    const config = getConfig({ isTrusted: false });
    expect(config.pythonPath).toBe('');
  });

  it('uses fallback defaults for missing keys', () => {
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn((_key: string, defaultValue?: unknown) => defaultValue),
      update: vi.fn(),
      inspect: vi.fn(() => ({})),
    } as never);

    const config = getConfig();
    expect(config.defaultVoice).toBe('bm_george');
    expect(config.speed).toBe(1.0);
    expect(config.backend).toBe('python');
    expect(config.cleanMarkdownAndComments).toBe(true);
  });
});
