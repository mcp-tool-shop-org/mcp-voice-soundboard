import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspace } from 'vscode';

// Mock the MCP SDK (Vitest 5 requires function/class implementations for `new` constructors)
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: vi.fn().mockImplementation(function () {
    return {
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn().mockImplementation(function () {
    return {
      close: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  EXTENSION_CLIENT_VERSION,
  getClient,
  startServer,
  stopServer,
  isConnected,
} from '../../mcp/lifecycle.js';
import type { ExtensionConfig } from '../../config.js';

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

describe('lifecycle', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    (workspace as { isTrusted: boolean }).isTrusted = true;
    await stopServer();
  });

  describe('getClient / isConnected', () => {
    it('returns null when no server started', () => {
      expect(getClient()).toBeNull();
      expect(isConnected()).toBe(false);
    });
  });

  describe('startServer', () => {
    it('refuses to spawn local MCP server in an untrusted workspace', async () => {
      await expect(startServer(makeConfig(), { isTrusted: false })).rejects.toThrow(/untrusted workspace/i);
      expect(StdioClientTransport).not.toHaveBeenCalled();
      expect(isConnected()).toBe(false);
    });

    it('creates transport with npx and backend arg', async () => {
      await startServer(makeConfig({ backend: 'python' }));
      expect(StdioClientTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          command: 'npx',
          args: ['@mcptoolshop/voice-soundboard-mcp', '--backend=python'],
        }),
      );
    });

    it('adds format arg when not wav', async () => {
      await startServer(makeConfig({ format: 'mp3' }));
      expect(StdioClientTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          args: ['@mcptoolshop/voice-soundboard-mcp', '--backend=python', '--format=mp3'],
        }),
      );
    });

    it('omits format arg for wav (default)', async () => {
      await startServer(makeConfig({ format: 'wav' }));
      const args = vi.mocked(StdioClientTransport).mock.calls[0][0].args;
      expect(args).not.toContain(expect.stringContaining('--format'));
    });

    it('passes OPENAI_API_KEY for http backend', async () => {
      await startServer(makeConfig({ backend: 'http', openaiApiKey: 'sk-test' }));
      const env = vi.mocked(StdioClientTransport).mock.calls[0][0].env;
      expect(env!.OPENAI_API_KEY).toBe('sk-test');
    });

    it('passes custom python path in env', async () => {
      await startServer(makeConfig({ pythonPath: '/opt/python3' }));
      const env = vi.mocked(StdioClientTransport).mock.calls[0][0].env;
      expect(env!.VOICE_SOUNDBOARD_PYTHON).toBe('/opt/python3');
    });

    it('always sets VOICE_SOUNDBOARD_ARTIFACT_MODE', async () => {
      await startServer(makeConfig());
      const env = vi.mocked(StdioClientTransport).mock.calls[0][0].env;
      expect(env!.VOICE_SOUNDBOARD_ARTIFACT_MODE).toBe('path');
    });

    it('creates client with v1.1.0 client version', async () => {
      await startServer(makeConfig());
      expect(EXTENSION_CLIENT_VERSION).toBe('1.1.0');
      expect(Client).toHaveBeenCalledWith(
        { name: 'vscode-voice-soundboard', version: '1.1.0' },
        { capabilities: {} },
      );
    });

    it('connects client to transport', async () => {
      const client = await startServer(makeConfig());
      expect(client.connect).toHaveBeenCalled();
    });

    it('returns existing client on second call', async () => {
      const first = await startServer(makeConfig());
      const second = await startServer(makeConfig());
      expect(first).toBe(second);
      expect(Client).toHaveBeenCalledTimes(1);
    });

    it('sets isConnected to true after start', async () => {
      await startServer(makeConfig());
      expect(isConnected()).toBe(true);
      expect(getClient()).not.toBeNull();
    });
  });

  describe('stopServer', () => {
    it('closes client and transport', async () => {
      const client = await startServer(makeConfig());
      await stopServer();
      expect(client.close).toHaveBeenCalled();
      expect(isConnected()).toBe(false);
      expect(getClient()).toBeNull();
    });

    it('handles close errors gracefully', async () => {
      const client = await startServer(makeConfig());
      vi.mocked(client.close).mockRejectedValue(new Error('close fail'));
      await expect(stopServer()).resolves.toBeUndefined();
      expect(isConnected()).toBe(false);
    });

    it('is safe to call when not connected', async () => {
      await expect(stopServer()).resolves.toBeUndefined();
    });
  });
});
