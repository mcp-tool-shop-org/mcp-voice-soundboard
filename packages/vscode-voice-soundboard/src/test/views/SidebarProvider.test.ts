import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Uri, commands, workspace } from 'vscode';
import { formatVttTime, getNonce, SidebarProvider } from '../../views/SidebarProvider.js';

const PKG_ROOT = join(__dirname, '..', '..', '..');

// Mock dependencies
vi.mock('../../mcp/client.js', () => ({
  speak: vi.fn(),
  getStatus: vi.fn(),
  dialogue: vi.fn(),
  interrupt: vi.fn(),
}));

vi.mock('../../mcp/lifecycle.js', () => ({
  isConnected: vi.fn(),
}));

vi.mock('../../audio/player.js', () => ({
  playAudio: vi.fn(),
  stopAudio: vi.fn(),
  isPlaying: vi.fn(),
}));

vi.mock('../../config.js', () => ({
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

import * as mcpClient from '../../mcp/client.js';
import { isConnected } from '../../mcp/lifecycle.js';
import { playAudio, stopAudio } from '../../audio/player.js';

describe('formatVttTime', () => {
  it('formats timestamps accurately across boundaries', () => {
    expect(formatVttTime(0)).toBe('00:00:00.000');
    expect(formatVttTime(500)).toBe('00:00:00.500');
    expect(formatVttTime(5000)).toBe('00:00:05.000');
    expect(formatVttTime(65000)).toBe('00:01:05.000');
    expect(formatVttTime(3661500)).toBe('01:01:01.500');
    expect(formatVttTime(1001)).toBe('00:00:01.001');
    expect(formatVttTime(7261999)).toBe('02:01:01.999');
  });
});

describe('getNonce', () => {
  it('generates cryptographically unique base64url nonces', () => {
    const a = getNonce();
    const b = getNonce();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('SidebarProvider', () => {
  let provider: SidebarProvider;
  let mockPostMessage: ReturnType<typeof vi.fn>;
  let messageHandler: (msg: Record<string, unknown>) => Promise<void>;
  let renderedHtml: string;
  let webviewOptions: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SidebarProvider(Uri.file('/ext'));
    mockPostMessage = vi.fn().mockResolvedValue(true);

    const mockWebviewView = {
      webview: {
        options: {} as Record<string, unknown>,
        html: '',
        onDidReceiveMessage: vi.fn((handler: (msg: Record<string, unknown>) => Promise<void>) => {
          messageHandler = handler;
        }),
        postMessage: mockPostMessage,
        asWebviewUri: vi.fn((uri: Uri) => uri),
        cspSource: 'https://mock.csp',
      },
    };

    vi.mocked(isConnected).mockReturnValue(false);
    provider.resolveWebviewView(mockWebviewView as never);
    renderedHtml = mockWebviewView.webview.html;
    webviewOptions = mockWebviewView.webview.options;
  });

  describe('security & packaging boundaries', () => {
    it('restricts localResourceRoots to media/ and loads assets from media/webview/', () => {
      expect(webviewOptions.enableScripts).toBe(true);
      const roots = webviewOptions.localResourceRoots as Uri[];
      expect(roots).toHaveLength(1);
      expect(roots[0].fsPath).toBe('/ext/media');
      expect(renderedHtml).toContain('/ext/media/webview/styles.css');
      expect(renderedHtml).toContain('/ext/media/webview/main.js');
      expect(renderedHtml).not.toContain('src/views/webview');
    });

    it('enforces strict CSP with cryptographic nonce and zero inline styles', () => {
      expect(renderedHtml).toContain('Content-Security-Policy');
      expect(renderedHtml).toContain("default-src 'none'");
      expect(renderedHtml).toContain("style-src https://mock.csp");
      expect(renderedHtml).toMatch(/script-src 'nonce-[A-Za-z0-9_-]{32}'/);
      expect(renderedHtml).not.toContain('unsafe-inline');
      expect(renderedHtml).not.toMatch(/\sstyle="/);
    });
  });

  describe('WCAG 2.2 AA accessibility markup & assets', () => {
    it('renders ARIA tablist, tabs, tabpanels, and polite live regions', () => {
      expect(renderedHtml).toContain('role="tablist"');
      expect(renderedHtml).toContain('role="tab"');
      expect(renderedHtml).toContain('aria-selected="true"');
      expect(renderedHtml).toContain('aria-controls="tab-speak"');
      expect(renderedHtml).toContain('aria-controls="tab-voices"');
      expect(renderedHtml).toContain('aria-controls="tab-dialogue"');
      expect(renderedHtml).toContain('role="tabpanel"');
      expect(renderedHtml).toContain('aria-labelledby="tab-btn-speak"');
      expect(renderedHtml).toContain('role="status" aria-live="polite"');
      expect(renderedHtml).toContain('id="srAnnounce"');
      expect(renderedHtml).toContain('id="voiceCount"');
    });

    it('includes keyboard tablist navigation & reduced-motion support in shipped webview assets', () => {
      const mainJs = readFileSync(join(PKG_ROOT, 'media', 'webview', 'main.js'), 'utf-8');
      const stylesCss = readFileSync(join(PKG_ROOT, 'media', 'webview', 'styles.css'), 'utf-8');

      expect(mainJs).toContain('ArrowRight');
      expect(mainJs).toContain('ArrowLeft');
      expect(mainJs).toContain('Home');
      expect(mainJs).toContain('End');
      expect(mainJs).toContain('aria-selected');
      expect(mainJs).toContain('untrustedWorkspace');
      expect(mainJs).not.toContain("style='");

      expect(stylesCss).toContain('prefers-reduced-motion: reduce');
      expect(stylesCss).toContain(':focus-visible');
      expect(stylesCss).toContain('button.secondary');
    });
  });

  describe('webview message handlers', () => {
    it('speaks text and notifies speaking state', async () => {
      vi.mocked(mcpClient.speak).mockResolvedValue({
        traceId: 't1',
        voiceUsed: 'bm_george',
        speed: 1.0,
        artifactMode: 'path',
        audioPath: '/tmp/out.wav',
        format: 'wav',
      });

      await messageHandler({ type: 'speak', text: 'hello', voice: 'bm_george', speed: 1.0 });

      expect(mcpClient.speak).toHaveBeenCalledWith('hello', 'bm_george', 1.0);
      expect(playAudio).toHaveBeenCalledWith('/tmp/out.wav');
      expect(mockPostMessage).toHaveBeenCalledWith({ type: 'speaking', speaking: true });
      expect(mockPostMessage).toHaveBeenCalledWith({ type: 'speaking', speaking: false });
    });

    it('stops audio and interrupts MCP', async () => {
      vi.mocked(mcpClient.interrupt).mockResolvedValue({ interrupted: true, reason: 'manual' });
      await messageHandler({ type: 'stop' });
      expect(stopAudio).toHaveBeenCalled();
      expect(mcpClient.interrupt).toHaveBeenCalled();
      expect(mockPostMessage).toHaveBeenCalledWith({ type: 'speaking', speaking: false });
    });

    it('handles selectDefaultVoice, manageTrust, setApiKey, and openDiagnostics', async () => {
      await messageHandler({ type: 'selectDefaultVoice', voiceId: 'af_jessica', voiceName: 'Jessica' });
      expect(workspace.getConfiguration).toHaveBeenCalledWith('voiceSoundboard');
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: 'defaultVoiceUpdated',
        voiceId: 'af_jessica',
        voiceName: 'Jessica',
      });

      await messageHandler({ type: 'manageTrust' });
      expect(commands.executeCommand).toHaveBeenCalledWith('workbench.trust.manage');

      await messageHandler({ type: 'setApiKey' });
      expect(commands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.setApiKey');

      await messageHandler({ type: 'openDiagnostics' });
      expect(commands.executeCommand).toHaveBeenCalledWith('voiceSoundboard.diagnostics');
    });

    it('posts untrustedWorkspace message when notifyUntrusted is called', () => {
      provider.notifyUntrusted('Workspace trust required');
      expect(mockPostMessage).toHaveBeenCalledWith({
        type: 'untrustedWorkspace',
        message: 'Workspace trust required',
      });
    });

    it('posts full status when connected', async () => {
      vi.mocked(isConnected).mockReturnValue(true);
      vi.mocked(mcpClient.getStatus).mockResolvedValue({
        voices: [{ id: 'v1', name: 'V1', gender: 'male', accent: 'US', style: 'calm', language: 'en' }],
        presets: [],
        defaultVoice: 'v1',
        backend: { type: 'mock', ready: true },
      });

      await messageHandler({ type: 'requestStatus' });
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'status',
          connected: true,
          voices: expect.arrayContaining([expect.objectContaining({ id: 'v1' })]),
        }),
      );
    });
  });
});
