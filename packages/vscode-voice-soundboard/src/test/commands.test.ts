import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, workspace, commands as vsCommands, createMockSecretStorage } from 'vscode';

// Mock dependencies
vi.mock('../mcp/client.js', () => ({
  getStatus: vi.fn(),
  speak: vi.fn(),
  dialogue: vi.fn(),
  interrupt: vi.fn(),
}));

vi.mock('../mcp/lifecycle.js', () => ({
  isConnected: vi.fn(),
}));

vi.mock('../audio/player.js', () => ({
  playAudio: vi.fn(),
  stopAudio: vi.fn(),
}));

vi.mock('../setup.js', () => ({
  collectBackendDiagnostics: vi.fn().mockResolvedValue({
    workspaceTrusted: true,
    backend: 'python',
    hasApiKey: false,
    pythonResolved: 'python3',
    pythonVersion: 'Python 3.12.2',
    kokoroInstalled: true,
  }),
}));

vi.mock('../config.js', () => ({
  getConfig: vi.fn(() => ({
    defaultVoice: 'bm_george',
    speed: 1.0,
    backend: 'python',
    autoStart: true,
    format: 'wav',
    cleanMarkdownAndComments: true,
    openaiApiKey: '',
    pythonPath: '',
  })),
}));

import * as mcpClient from '../mcp/client.js';
import { isConnected } from '../mcp/lifecycle.js';
import { playAudio, stopAudio } from '../audio/player.js';
import { getConfig } from '../config.js';
import {
  refreshVoiceCache,
  speakText,
  speakSelection,
  stopSpeaking,
  setVoice,
  setPreset,
  exportDialogueCommand,
  showQuickMenu,
  setApiKeyCommand,
  clearApiKeyCommand,
  showDiagnosticsCommand,
  togglePanel,
  getActivePresetName,
} from '../commands.js';

describe('commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (workspace as { isTrusted: boolean }).isTrusted = true;
    vi.mocked(getConfig).mockReturnValue({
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

  describe('refreshVoiceCache', () => {
    it('does nothing when not connected', async () => {
      vi.mocked(isConnected).mockReturnValue(false);
      await refreshVoiceCache();
      expect(mcpClient.getStatus).not.toHaveBeenCalled();
    });

    it('fetches voices and presets when connected', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(mcpClient.getStatus).mockResolvedValue({
        voices: [{ id: 'v1', name: 'Voice 1', gender: 'male', accent: 'US', style: 'calm', language: 'en' }],
        presets: [{ name: 'narrator', voice: 'bm_george', speed: 0.95, description: 'Calm narration' }],
        defaultVoice: 'v1',
        backend: { type: 'mock', ready: true },
      });

      await refreshVoiceCache();
      expect(mcpClient.getStatus).toHaveBeenCalled();
    });

    it('swallows errors silently', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(mcpClient.getStatus).mockRejectedValue(new Error('fail'));
      await expect(refreshVoiceCache()).resolves.toBeUndefined();
    });
  });

  describe('speakText', () => {
    it('shows warning when not connected', async () => {
      vi.mocked(isConnected).mockReturnValue(false);
      await speakText();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('not connected'),
      );
    });

    it('does nothing when user cancels input box', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(window.showInputBox).mockResolvedValue(undefined);
      await speakText();
      expect(mcpClient.speak).not.toHaveBeenCalled();
    });

    it('speaks text from input box', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(window.showInputBox).mockResolvedValue('Hello world');
      vi.mocked(mcpClient.speak).mockResolvedValue({
        traceId: 't1',
        voiceUsed: 'bm_george',
        speed: 1.0,
        artifactMode: 'path',
        audioPath: '/tmp/out.wav',
        format: 'wav',
      });

      await speakText();
      expect(mcpClient.speak).toHaveBeenCalledWith('Hello world', 'bm_george', 1.0);
      expect(playAudio).toHaveBeenCalledWith('/tmp/out.wav');
    });

    it('shows error on speak failure', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(window.showInputBox).mockResolvedValue('test');
      vi.mocked(mcpClient.speak).mockRejectedValue(new Error('TTS failed'));

      await speakText();
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('TTS failed'),
      );
    });
  });

  describe('speakSelection', () => {
    it('shows warning when not connected', async () => {
      vi.mocked(isConnected).mockReturnValue(false);
      await speakSelection();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('not connected'),
      );
    });

    it('warns when no active editor', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      window.activeTextEditor = undefined;
      await speakSelection();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('No active editor'),
      );
    });

    it('warns when no text selected', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      window.activeTextEditor = {
        document: { getText: vi.fn().mockReturnValue(''), languageId: 'markdown' },
        selection: {},
      } as never;
      await speakSelection();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('No text selected'),
      );
    });

    it('cleans markdown & code comments when cleanMarkdownAndComments is enabled', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      window.activeTextEditor = {
        document: {
          getText: vi.fn().mockReturnValue('// **Hello** from [Voice Soundboard](https://example.com)'),
          languageId: 'typescript',
        },
        selection: {},
      } as never;
      vi.mocked(mcpClient.speak).mockResolvedValue({
        traceId: 't1',
        voiceUsed: 'bm_george',
        speed: 1.0,
        artifactMode: 'path',
        audioPath: '/tmp/out.wav',
        format: 'wav',
      });

      await speakSelection();
      expect(mcpClient.speak).toHaveBeenCalledWith('Hello from Voice Soundboard', 'bm_george', 1.0);
    });

    it('preserves raw selection when cleanMarkdownAndComments is false', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(getConfig).mockReturnValue({
        defaultVoice: 'bm_george',
        speed: 1.0,
        backend: 'python',
        autoStart: true,
        format: 'wav',
        cleanMarkdownAndComments: false,
        openaiApiKey: '',
        pythonPath: '',
      });
      window.activeTextEditor = {
        document: { getText: vi.fn().mockReturnValue('## **Raw**'), languageId: 'markdown' },
        selection: {},
      } as never;
      vi.mocked(mcpClient.speak).mockResolvedValue({
        traceId: 't1',
        voiceUsed: 'bm_george',
        speed: 1.0,
        artifactMode: 'path',
        audioPath: '/tmp/out.wav',
        format: 'wav',
      });

      await speakSelection();
      expect(mcpClient.speak).toHaveBeenCalledWith('## **Raw**', 'bm_george', 1.0);
    });
  });

  describe('stopSpeaking', () => {
    it('stops audio and interrupts MCP', () => {
      vi.mocked(mcpClient.interrupt).mockResolvedValue({
        interrupted: true,
        reason: 'manual',
      });

      stopSpeaking();
      expect(stopAudio).toHaveBeenCalled();
      expect(mcpClient.interrupt).toHaveBeenCalled();
    });
  });

  describe('setVoice & setPreset', () => {
    it('shows quick pick with voice options', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(mcpClient.getStatus).mockResolvedValue({
        voices: [{ id: 'v1', name: 'Voice 1', gender: 'male', accent: 'US', style: 'calm', language: 'en' }],
        presets: [{ name: 'narrator', voice: 'bm_george', speed: 0.95, description: 'Calm narration' }],
        defaultVoice: 'v1',
        backend: { type: 'mock', ready: true },
      });
      await refreshVoiceCache();
      vi.clearAllMocks();

      vi.mocked(window.showQuickPick).mockResolvedValue(undefined);
      await setVoice();
      expect(window.showQuickPick).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ label: 'Voice 1', detail: 'v1' })]),
        expect.objectContaining({ placeHolder: 'Select a voice' }),
      );
    });

    it('switches preset and updates defaultVoice + speed', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      const preset = { name: 'narrator', voice: 'bm_george', speed: 0.95, description: 'Calm narration' };
      vi.mocked(mcpClient.getStatus).mockResolvedValue({
        voices: [{ id: 'bm_george', name: 'George', gender: 'male', accent: 'British', style: 'warm', language: 'en-GB' }],
        presets: [preset],
        defaultVoice: 'bm_george',
        backend: { type: 'mock', ready: true },
      });
      await refreshVoiceCache();
      vi.clearAllMocks();

      vi.mocked(window.showQuickPick).mockResolvedValue({
        label: 'Narrator',
        description: 'bm_george · 0.95x',
        detail: 'Calm narration',
        preset,
      } as never);

      await setPreset();
      expect(getActivePresetName()).toBe('narrator');
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('Narrator'),
      );
    });
  });

  describe('exportDialogueCommand', () => {
    it('exports selected dialogue from active editor as WebVTT', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      window.activeTextEditor = {
        document: { getText: vi.fn().mockReturnValue('Alice: Hello!\nBob: Hi there!') },
        selection: {},
      } as never;
      (workspace as { workspaceFolders: unknown }).workspaceFolders = [
        { uri: { fsPath: '/workspace' } },
      ];
      vi.mocked(mcpClient.dialogue).mockResolvedValue({
        lineCount: 2,
        speakers: ['Alice', 'Bob'],
        cast: { Alice: 'af_jessica', Bob: 'bm_george' },
        artifacts: [
          { type: 'line', speaker: 'Alice', voice: 'af_jessica', text: 'Hello!', durationMs: 1200 },
          { type: 'line', speaker: 'Bob', voice: 'bm_george', text: 'Hi there!', durationMs: 1400 },
        ],
        totalDurationMs: 2600,
      });

      await exportDialogueCommand();
      expect(mcpClient.dialogue).toHaveBeenCalledWith('Alice: Hello!\nBob: Hi there!', undefined, 1.0);
      expect(workspace.fs.writeFile).toHaveBeenCalled();
    });
  });

  describe('showQuickMenu', () => {
    it('dispatches the selected Quick Menu command', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(window.showQuickPick).mockResolvedValue({
        label: '$(pulse) Backend Diagnostics',
        commandId: 'voiceSoundboard.diagnostics',
      } as never);

      await showQuickMenu();
      expect(vsCommands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.diagnostics');
    });
  });

  describe('SecretStorage API key commands & Diagnostics', () => {
    it('stores API key via SecretStorage password input and never prints it in diagnostics', async () => {
      const secrets = createMockSecretStorage();
      vi.mocked(window.showInputBox).mockResolvedValue('sk-live-super-secret-999');

      const saved = await setApiKeyCommand(secrets as never);
      expect(saved).toBe(true);
      expect(secrets.store).toHaveBeenCalledWith(
        'voiceSoundboard.openaiApiKey',
        'sk-live-super-secret-999',
      );

      const channel = { appendLine: vi.fn(), show: vi.fn(), dispose: vi.fn() };
      const report = await showDiagnosticsCommand(secrets as never, channel as never);
      expect(report).toContain('Voice Soundboard Diagnostics');
      expect(report).toContain('Workspace Trust: Trusted');
      expect(report).not.toContain('sk-live-super-secret-999');
      expect(channel.show).toHaveBeenCalledWith(true);

      await clearApiKeyCommand(secrets as never);
      expect(secrets.delete).toHaveBeenCalledWith('voiceSoundboard.openaiApiKey');
    });
  });

  describe('togglePanel', () => {
    it('executes sidebar focus command', () => {
      togglePanel();
      expect(vsCommands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.sidebar.focus');
    });
  });
});
