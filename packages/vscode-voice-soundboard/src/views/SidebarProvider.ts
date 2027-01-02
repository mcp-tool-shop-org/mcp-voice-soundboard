import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import * as mcpClient from "../mcp/client.js";
import { isConnected } from "../mcp/lifecycle.js";
import { playAudio, stopAudio } from "../audio/player.js";
import { getConfig } from "../config.js";
import { exportDialogueToVtt, formatVttTime } from "../dialogue.js";

export { formatVttTime };

export interface SidebarCallbacks {
  readonly onVoiceChanged?: (voiceId: string) => void;
  readonly onPresetChanged?: (presetName: string | undefined) => void;
  readonly onSpeakingChanged?: (speaking: boolean) => void;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private dialogueAbort: AbortController | null = null;
  private lastBanner: { kind: "setup" | "untrusted"; message: string; backend?: string } | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly callbacks: SidebarCallbacks = {},
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case "speak":
          await this.handleSpeak(msg.text, msg.voice, msg.speed);
          break;
        case "stop":
          this.handleStop();
          break;
        case "preview":
          await this.handlePreview(msg.voiceId, msg.voiceName);
          break;
        case "selectDefaultVoice":
          await this.handleSelectDefaultVoice(msg.voiceId, msg.voiceName);
          break;
        case "selectPreset":
          this.callbacks.onPresetChanged?.(typeof msg.presetName === "string" ? msg.presetName : undefined);
          break;
        case "dialogue":
          await this.handleDialogue(msg.script, msg.cast, msg.speed);
          break;
        case "exportDialogue":
          await this.handleExportDialogue(msg.script, msg.cast, msg.speed);
          break;
        case "requestStatus":
          await this.sendStatus();
          break;
        case "openSettings":
          vscode.commands.executeCommand("workbench.action.openSettings", "voiceSoundboard");
          break;
        case "manageTrust":
          vscode.commands.executeCommand("workbench.trust.manage");
          break;
        case "setApiKey":
          vscode.commands.executeCommand("voiceSoundboard.setApiKey");
          break;
        case "openDiagnostics":
          vscode.commands.executeCommand("voiceSoundboard.diagnostics");
          break;
      }
    });

    if (this.lastBanner?.kind === "untrusted") {
      this.postMessage({ type: "untrustedWorkspace", message: this.lastBanner.message });
    } else if (this.lastBanner?.kind === "setup") {
      this.postMessage({
        type: "setupRequired",
        message: this.lastBanner.message,
        backend: this.lastBanner.backend ?? "python",
      });
    } else if (isConnected()) {
      void this.sendStatus();
    }
  }

  notifyConnected(): void {
    this.lastBanner = null;
    void this.sendStatus();
  }

  notifySetupRequired(message: string, backend: string): void {
    this.lastBanner = { kind: "setup", message, backend };
    this.postMessage({ type: "setupRequired", message, backend });
  }

  notifyUntrusted(message: string): void {
    this.lastBanner = { kind: "untrusted", message };
    this.postMessage({ type: "untrustedWorkspace", message });
  }

  notifyConfigChanged(): void {
    if (isConnected()) {
      void this.sendStatus();
    }
  }

  private async handleSpeak(text: string, voice?: string, speed?: number): Promise<void> {
    if (!text) return;
    this.callbacks.onSpeakingChanged?.(true);
    this.postMessage({ type: "speaking", speaking: true });
    try {
      const result = await mcpClient.speak(text, voice, speed);
      if (result.audioPath) {
        playAudio(result.audioPath);
      }
      this.postMessage({ type: "speakResult", duration: result.durationMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: "error", message: msg });
    } finally {
      this.callbacks.onSpeakingChanged?.(false);
      this.postMessage({ type: "speaking", speaking: false });
    }
  }

  private handleStop(): void {
    stopAudio();
    this.dialogueAbort?.abort();
    mcpClient.interrupt().catch(() => {});
    this.callbacks.onSpeakingChanged?.(false);
    this.postMessage({ type: "speaking", speaking: false });
  }

  private async handlePreview(voiceId: string, voiceName: string): Promise<void> {
    try {
      const result = await mcpClient.speak(`Hello, I'm ${voiceName}.`, voiceId);
      if (result.audioPath) {
        playAudio(result.audioPath);
      }
    } catch {
      // silent fail for previews
    }
  }

  private async handleSelectDefaultVoice(voiceId: string, voiceName?: string): Promise<void> {
    if (!voiceId) return;
    const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
    await cfg.update("defaultVoice", voiceId, vscode.ConfigurationTarget.Global);
    this.callbacks.onVoiceChanged?.(voiceId);
    this.callbacks.onPresetChanged?.(undefined);
    this.postMessage({
      type: "defaultVoiceUpdated",
      voiceId,
      voiceName: voiceName || voiceId,
    });
  }

  private async handleDialogue(
    script: string,
    cast?: Record<string, string>,
    speed?: number,
  ): Promise<void> {
    if (!script) return;
    this.dialogueAbort?.abort();
    const abort = new AbortController();
    this.dialogueAbort = abort;

    this.callbacks.onSpeakingChanged?.(true);
    this.postMessage({ type: "speaking", speaking: true });
    try {
      const result = await mcpClient.dialogue(script, cast, speed);
      for (const artifact of result.artifacts) {
        if (abort.signal.aborted) break;
        if (artifact.type === "line" && artifact.audioPath) {
          playAudio(artifact.audioPath);
          await new Promise((r) => {
            const timer = setTimeout(r, artifact.durationMs + 200);
            abort.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                r(undefined);
              },
              { once: true },
            );
          });
        } else if (artifact.type === "pause") {
          await new Promise((r) => {
            const timer = setTimeout(r, artifact.durationMs);
            abort.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                r(undefined);
              },
              { once: true },
            );
          });
        }
      }
      if (!abort.signal.aborted) {
        this.postMessage({ type: "dialogueResult", totalDuration: result.totalDurationMs });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.postMessage({ type: "error", message: msg });
      }
    } finally {
      this.dialogueAbort = null;
      this.callbacks.onSpeakingChanged?.(false);
      this.postMessage({ type: "speaking", speaking: false });
    }
  }

  private async handleExportDialogue(
    script: string,
    cast?: Record<string, string>,
    speed?: number,
  ): Promise<void> {
    if (!script) return;
    this.callbacks.onSpeakingChanged?.(true);
    this.postMessage({ type: "speaking", speaking: true });
    try {
      const exported = await exportDialogueToVtt(script, cast, speed);
      if (exported) {
        this.postMessage({
          type: "exportResult",
          lineCount: exported.result.lineCount,
          totalDuration: exported.result.totalDurationMs,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: "error", message: msg });
    } finally {
      this.callbacks.onSpeakingChanged?.(false);
      this.postMessage({ type: "speaking", speaking: false });
    }
  }

  private async sendStatus(): Promise<void> {
    if (this.lastBanner?.kind === "untrusted") {
      this.postMessage({ type: "untrustedWorkspace", message: this.lastBanner.message });
      return;
    }
    if (!isConnected()) {
      this.postMessage({ type: "status", connected: false });
      return;
    }
    try {
      const status = await mcpClient.getStatus();
      const config = getConfig();
      this.postMessage({
        type: "status",
        connected: true,
        voices: status.voices,
        presets: status.presets,
        defaultVoice: config.defaultVoice,
        defaultSpeed: config.speed,
        backend: status.backend,
      });
    } catch {
      this.postMessage({ type: "status", connected: false });
    }
  }

  private postMessage(msg: unknown): void {
    this.view?.webview.postMessage(msg);
  }

  private getHtml(webview: vscode.Webview): string {
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "webview", "styles.css"),
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "webview", "main.js"),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
  <title>Voice Soundboard</title>
</head>
<body>
  <div class="tabs" role="tablist" aria-label="Voice Soundboard sections">
    <button
      type="button"
      class="tab active"
      id="tab-btn-speak"
      role="tab"
      aria-selected="true"
      aria-controls="tab-speak"
      tabindex="0"
      data-tab="speak"
    >Speak</button>
    <button
      type="button"
      class="tab"
      id="tab-btn-voices"
      role="tab"
      aria-selected="false"
      aria-controls="tab-voices"
      tabindex="-1"
      data-tab="voices"
    >Voices</button>
    <button
      type="button"
      class="tab"
      id="tab-btn-dialogue"
      role="tab"
      aria-selected="false"
      aria-controls="tab-dialogue"
      tabindex="-1"
      data-tab="dialogue"
    >Dialogue</button>
  </div>

  <div class="status-row">
    <div class="status-chip" id="statusChip" role="status" aria-live="polite" aria-atomic="true">Connecting...</div>
  </div>
  <div id="srAnnounce" class="sr-only" aria-live="polite" aria-atomic="true"></div>

  <!-- Speak Tab -->
  <section
    class="tab-content active"
    id="tab-speak"
    role="tabpanel"
    aria-labelledby="tab-btn-speak"
    tabindex="0"
  >
    <div class="presets" id="presets" role="group" aria-label="Voice presets"></div>
    <label for="speakText" class="sr-only">Text to speak</label>
    <textarea id="speakText" placeholder="Type or paste text to speak..." rows="5" aria-label="Text to speak"></textarea>
    <div class="controls">
      <label for="voiceSelect" class="sr-only">Active voice</label>
      <select id="voiceSelect" aria-label="Active voice"></select>
      <div class="speed-control">
        <label for="speedSlider">Speed</label>
        <input
          type="range"
          id="speedSlider"
          min="0.5"
          max="2.0"
          step="0.05"
          value="1.0"
          aria-label="Speech speed multiplier"
          aria-valuemin="0.5"
          aria-valuemax="2.0"
          aria-valuenow="1.0"
        >
        <span id="speedValue" aria-hidden="true">1.0x</span>
      </div>
    </div>
    <div class="actions">
      <button type="button" id="speakBtn" class="primary" disabled>Speak</button>
      <button type="button" id="stopBtn" class="danger hidden">Stop</button>
    </div>
  </section>

  <!-- Voices Tab -->
  <section
    class="tab-content"
    id="tab-voices"
    role="tabpanel"
    aria-labelledby="tab-btn-voices"
    tabindex="0"
    hidden
  >
    <label for="voiceSearch" class="sr-only">Search voices by name, ID, accent, language, or style</label>
    <input
      type="search"
      id="voiceSearch"
      placeholder="Search voices (name, language, accent, style)..."
      aria-label="Search voices by name, language, accent, or style"
    >
    <div class="filters" id="voiceFilters" role="group" aria-label="Voice filters"></div>
    <div class="voice-count" id="voiceCount" role="status" aria-live="polite"></div>
    <div class="voice-list" id="voiceList" role="list" aria-label="Available voices"></div>
  </section>

  <!-- Dialogue Tab -->
  <section
    class="tab-content"
    id="tab-dialogue"
    role="tabpanel"
    aria-labelledby="tab-btn-dialogue"
    tabindex="0"
    hidden
  >
    <label for="dialogueScript" class="sr-only">Multi-speaker dialogue script</label>
    <textarea
      id="dialogueScript"
      placeholder="Alice: Hello there!&#10;Bob: Hi Alice, how are you?"
      rows="8"
      class="mono"
      aria-label="Multi-speaker dialogue script"
    ></textarea>
    <div id="castPanel" class="cast-panel" aria-label="Speaker cast assignments"></div>
    <div class="actions">
      <button type="button" id="dialoguePlayBtn" class="primary" disabled>Play All</button>
      <button type="button" id="dialogueExportBtn" class="secondary" disabled>Export VTT</button>
    </div>
  </section>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

export function getNonce(): string {
  return randomBytes(24).toString("base64url");
}
