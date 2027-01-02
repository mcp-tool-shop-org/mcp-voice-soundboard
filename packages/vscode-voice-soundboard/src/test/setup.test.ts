import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, workspace, commands, env } from 'vscode';
import type { ExtensionConfig } from '../config.js';

// Mock child_process.execFile (shell-free)
const mockExecFile = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

import {
  collectBackendDiagnostics,
  ensureBackendReady,
  parsePythonCandidate,
} from '../setup.js';

function makeConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    defaultVoice: 'bm_george',
    speed: 1.0,
    backend: 'python',
    autoStart: true,
    format: 'wav',
    cleanMarkdownAndComments: true,
    openaiApiKey: '',
    pythonPath: '',
    ...overrides,
  };
}

function mockExecFileFailure(err: Error = new Error('not found')) {
  mockExecFile.mockImplementation(
    (_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(err, '', '');
    },
  );
}

describe('parsePythonCandidate', () => {
  it('parses standard path with zero shell interpolation', () => {
    expect(parsePythonCandidate('/usr/bin/python3')).toEqual({
      command: '/usr/bin/python3',
      prefixArgs: [],
      display: '/usr/bin/python3',
    });
  });

  it('parses Windows py -3 launcher cleanly', () => {
    expect(parsePythonCandidate('py -3')).toEqual({
      command: 'py',
      prefixArgs: ['-3'],
      display: 'py -3',
    });
  });

  it('rejects empty or control-character paths', () => {
    expect(parsePythonCandidate('')).toBeNull();
    expect(parsePythonCandidate('python\nrm -rf /')).toBeNull();
    expect(parsePythonCandidate('python\0evil')).toBeNull();
  });
});

describe('ensureBackendReady', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (workspace as { isTrusted: boolean }).isTrusted = true;
  });

  describe('Workspace Trust enforcement', () => {
    it('blocks local subprocess execution in untrusted workspaces and offers Manage Workspace Trust', async () => {
      vi.mocked(window.showWarningMessage).mockResolvedValue('Manage Workspace Trust' as never);
      const result = await ensureBackendReady(makeConfig({ backend: 'python' }), { isTrusted: false });

      expect(result.ready).toBe(false);
      expect(result.untrustedBlocked).toBe(true);
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(commands.executeCommand).toHaveBeenCalledWith('workbench.trust.manage');
    });

    it('skips Python probing in collectBackendDiagnostics when workspace is untrusted', async () => {
      const diag = await collectBackendDiagnostics(makeConfig(), { isTrusted: false });
      expect(diag.workspaceTrusted).toBe(false);
      expect(diag.pythonResolved).toBeNull();
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe('mock backend', () => {
    it('returns ready immediately in a trusted workspace', async () => {
      const result = await ensureBackendReady(makeConfig({ backend: 'mock' }));
      expect(result).toEqual({ backend: 'mock', ready: true });
    });
  });

  describe('http backend', () => {
    it('returns ready when API key is set', async () => {
      const result = await ensureBackendReady(makeConfig({ backend: 'http', openaiApiKey: 'sk-test' }));
      expect(result).toEqual({ backend: 'http', ready: true });
    });

    it('shows warning when API key is missing', async () => {
      vi.mocked(window.showWarningMessage).mockResolvedValue(undefined);
      const result = await ensureBackendReady(makeConfig({ backend: 'http' }));
      expect(window.showWarningMessage).toHaveBeenCalled();
      expect(result.ready).toBe(false);
    });

    it('runs SecretStorage setApiKey command when user clicks "Set API Key (SecretStorage)"', async () => {
      vi.mocked(window.showWarningMessage).mockResolvedValue('Set API Key (SecretStorage)' as never);
      const result = await ensureBackendReady(makeConfig({ backend: 'http' }));
      expect(commands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.setApiKey');
      expect(result.ready).toBe(false);
    });

    it('switches to mock when user clicks "Use Mock"', async () => {
      vi.mocked(window.showWarningMessage).mockResolvedValue('Use Mock' as never);
      const result = await ensureBackendReady(makeConfig({ backend: 'http' }));
      expect(result).toEqual({ backend: 'mock', ready: true });
    });

    it('falls through to Python setup on "Use Python Instead"', async () => {
      mockExecFileFailure();
      vi.mocked(window.showWarningMessage)
        .mockResolvedValueOnce('Use Python Instead' as never)
        .mockResolvedValue(undefined);

      const result = await ensureBackendReady(makeConfig({ backend: 'http' }));
      expect(result.ready).toBe(false);
    });
  });

  describe('python backend', () => {
    it('returns ready when Python + Kokoro are installed via shell-free execFile', async () => {
      mockExecFile
        .mockImplementationOnce((_cmd: string, args: string[], _opts: unknown, cb: Function) => {
          expect(args).toContain('--version');
          cb(null, 'Python 3.11.0', '');
        })
        .mockImplementationOnce((_cmd: string, args: string[], _opts: unknown, cb: Function) => {
          expect(args).toContain('-c');
          cb(null, 'ok', '');
        });

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(result).toEqual({ backend: 'python', ready: true });
    });

    it('uses custom pythonPath via execFile without shell interpolation', async () => {
      mockExecFile
        .mockImplementationOnce((cmd: string, args: string[], _opts: unknown, cb: Function) => {
          expect(cmd).toBe('/custom/python');
          expect(args).toEqual(['--version']);
          cb(null, 'Python 3.12.0', '');
        })
        .mockImplementationOnce((cmd: string, args: string[], _opts: unknown, cb: Function) => {
          expect(cmd).toBe('/custom/python');
          expect(args).toEqual(['-c', "import kokoro_onnx; print('ok')"]);
          cb(null, 'ok', '');
        });

      const result = await ensureBackendReady(makeConfig({ backend: 'python', pythonPath: '/custom/python' }));
      expect(result.ready).toBe(true);
    });

    it('shows warning when Python not found', async () => {
      mockExecFileFailure();
      vi.mocked(window.showWarningMessage).mockResolvedValue(undefined);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('Python 3 not found'),
        expect.any(String),
        expect.any(String),
        expect.any(String),
      );
      expect(result.ready).toBe(false);
    });

    it('opens python.org on "Install Python"', async () => {
      mockExecFileFailure();
      vi.mocked(window.showWarningMessage).mockResolvedValue('Install Python' as never);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(env.openExternal).toHaveBeenCalled();
      expect(result.ready).toBe(false);
    });

    it('switches to http + SecretStorage command on "Set API Key (SecretStorage)"', async () => {
      mockExecFileFailure();
      vi.mocked(window.showWarningMessage).mockResolvedValue('Set API Key (SecretStorage)' as never);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(result.backend).toBe('http');
      expect(result.ready).toBe(false);
      expect(commands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.setApiKey');
    });

    it('switches to mock on "Use Mock"', async () => {
      mockExecFileFailure();
      vi.mocked(window.showWarningMessage).mockResolvedValue('Use Mock' as never);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(result).toEqual({ backend: 'mock', ready: true });
    });

    it('prompts to install Kokoro when Python found but Kokoro missing', async () => {
      mockExecFile
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(null, 'Python 3.11.0', '');
        })
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(new Error('no module'), '', '');
        });

      vi.mocked(window.showInformationMessage).mockResolvedValue(undefined);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('Kokoro'),
        expect.any(String),
        expect.any(String),
      );
      expect(result.ready).toBe(false);
    });

    it('installs Kokoro in terminal on "Install Now"', async () => {
      mockExecFile
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(null, 'Python 3.11.0', '');
        })
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(new Error('no module'), '', '');
        });

      vi.mocked(window.showInformationMessage).mockResolvedValue('Install Now' as never);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(window.createTerminal).toHaveBeenCalledWith('Voice Soundboard Setup');
      expect(result.ready).toBe(false);
      expect(result.message).toContain('Installing');
    });

    it('switches to mock on "Skip (Use Mock)"', async () => {
      mockExecFile
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(null, 'Python 3.11.0', '');
        })
        .mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
          cb(new Error('no module'), '', '');
        });

      vi.mocked(window.showInformationMessage).mockResolvedValue('Skip (Use Mock)' as never);

      const result = await ensureBackendReady(makeConfig({ backend: 'python' }));
      expect(result).toEqual({ backend: 'mock', ready: true });
    });
  });
});
