import * as vscode from "vscode";
import * as mcpClient from "./mcp/client.js";
import { isConnected } from "./mcp/lifecycle.js";
import { playAudio, stopAudio } from "./audio/player.js";
import { getConfig } from "./config.js";
import { prepareTextForSpeech } from "./textSanitizer.js";
import { exportDialogueToVtt } from "./dialogue.js";
import { collectBackendDiagnostics } from "./setup.js";
import {
  clearPlaintextApiKeySetting,
  deleteStoredApiKey,
  getStoredApiKey,
  setStoredApiKey,
} from "./secrets.js";
import type { PresetConfig, VoiceInfo } from "./mcp/types.js";

export interface CommandHooks {
  readonly onStateChange?: () => void;
  readonly onReconnectRequested?: () => Promise<void>;
  readonly getSecrets?: () => vscode.SecretStorage | undefined;
  readonly getOutputChannel?: () => vscode.OutputChannel;
}

let cachedVoices: VoiceInfo[] = [];
let cachedPresets: PresetConfig[] = [];
let activePresetName: string | undefined;
let hooks: CommandHooks = {};

export function setCommandHooks(nextHooks: CommandHooks): void {
  hooks = nextHooks;
}

export function getCachedVoices(): readonly VoiceInfo[] {
  return cachedVoices;
}

export function getCachedPresets(): readonly PresetConfig[] {
  return cachedPresets;
}

export function getActivePresetName(): string | undefined {
  return activePresetName;
}

export function setActivePresetName(name: string | undefined): void {
  activePresetName = name;
  hooks.onStateChange?.();
}

export function resolveVoiceDisplayName(voiceId: string): string {
  const match = cachedVoices.find((v) => v.id === voiceId);
  return match ? `${match.name} (${match.id})` : voiceId;
}

export async function refreshVoiceCache(): Promise<void> {
  if (!isConnected()) return;
  try {
    const status = await mcpClient.getStatus();
    cachedVoices = status.voices;
    cachedPresets = status.presets ?? [];
    hooks.onStateChange?.();
  } catch {
    // will retry on next call
  }
}

export async function speakText(): Promise<void> {
  if (!isConnected()) {
    vscode.window.showWarningMessage("Voice Soundboard: Server not connected");
    return;
  }

  const text = await vscode.window.showInputBox({
    prompt: "Enter text to speak",
    placeHolder: "Hello, world!",
  });
  if (!text) return;

  await doSpeak(text);
}

export async function speakSelection(): Promise<void> {
  if (!isConnected()) {
    vscode.window.showWarningMessage("Voice Soundboard: Server not connected");
    return;
  }

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage("Voice Soundboard: No active editor");
    return;
  }

  const rawSelection = editor.document.getText(editor.selection);
  if (!rawSelection || !rawSelection.trim()) {
    vscode.window.showWarningMessage("Voice Soundboard: No text selected");
    return;
  }

  const config = getConfig();
  const textToSpeak = prepareTextForSpeech(rawSelection, {
    stripSyntax: config.cleanMarkdownAndComments,
    languageId: editor.document.languageId,
  });

  await doSpeak(textToSpeak);
}

async function doSpeak(text: string): Promise<void> {
  const config = getConfig();
  try {
    const result = await mcpClient.speak(text, config.defaultVoice, config.speed);
    if (result.audioPath) {
      playAudio(result.audioPath);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Voice Soundboard: ${msg}`);
  }
}

export function stopSpeaking(): void {
  stopAudio();
  mcpClient.interrupt().catch(() => {
    // best-effort interrupt
  });
}

export async function setVoice(): Promise<void> {
  if (cachedVoices.length === 0) {
    await refreshVoiceCache();
  }

  const items = cachedVoices.map((v) => ({
    label: v.name,
    description: `${v.accent} ${v.gender} — ${v.style}`,
    detail: v.id,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a voice",
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (picked) {
    const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
    await cfg.update("defaultVoice", picked.detail, vscode.ConfigurationTarget.Global);
    activePresetName = undefined;
    hooks.onStateChange?.();
    vscode.window.showInformationMessage(`Voice set to ${picked.label}`);
  }
}

export async function setPreset(): Promise<void> {
  if (cachedPresets.length === 0) {
    await refreshVoiceCache();
  }

  if (cachedPresets.length === 0) {
    vscode.window.showWarningMessage("Voice Soundboard: No presets available (connect backend first)");
    return;
  }

  const items = cachedPresets.map((p) => ({
    label: p.name.charAt(0).toUpperCase() + p.name.slice(1),
    description: `${p.voice} · ${p.speed}x`,
    detail: p.description,
    preset: p,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a voice preset",
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (picked) {
    const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
    await cfg.update("defaultVoice", picked.preset.voice, vscode.ConfigurationTarget.Global);
    await cfg.update("speed", picked.preset.speed, vscode.ConfigurationTarget.Global);
    activePresetName = picked.preset.name;
    hooks.onStateChange?.();
    vscode.window.showInformationMessage(
      `Voice preset set to ${picked.label} (${picked.preset.voice}, ${picked.preset.speed}x)`,
    );
  }
}

export async function exportDialogueCommand(): Promise<void> {
  if (!isConnected()) {
    vscode.window.showWarningMessage("Voice Soundboard: Server not connected");
    return;
  }

  let script = "";
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const selected = editor.document.getText(editor.selection).trim();
    if (selected) {
      script = selected;
    } else {
      const fullText = editor.document.getText().trim();
      if (/^[^:\r\n]+:\s+\S/m.test(fullText)) {
        script = fullText;
      }
    }
  }

  if (!script) {
    const entered = await vscode.window.showInputBox({
      prompt: "Enter multi-speaker dialogue script (e.g., Alice: Hello! Bob: Hi there!)",
      placeHolder: "Alice: Hello there!",
    });
    if (!entered?.trim()) return;
    script = entered.trim();
  }

  const config = getConfig();
  try {
    await exportDialogueToVtt(script, undefined, config.speed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Voice Soundboard: Failed to export WebVTT — ${msg}`);
  }
}

export function togglePanel(): void {
  vscode.commands.executeCommand("voiceSoundboard.sidebar.focus");
}

export async function setApiKeyCommand(secrets?: vscode.SecretStorage): Promise<boolean> {
  const store = secrets ?? hooks.getSecrets?.();
  if (!store) {
    vscode.window.showErrorMessage("Voice Soundboard: SecretStorage is unavailable.");
    return false;
  }

  const apiKey = await vscode.window.showInputBox({
    prompt: "Enter your Cloud TTS API key (stored securely in VS Code SecretStorage)",
    placeHolder: "sk-...",
    password: true,
    ignoreFocusOut: true,
  });

  if (apiKey === undefined) return false;

  const trimmed = apiKey.trim();
  if (!trimmed) {
    vscode.window.showWarningMessage(
      "Voice Soundboard: Empty API key ignored. Use 'Clear Cloud API Key' to remove an existing key.",
    );
    return false;
  }

  await setStoredApiKey(store, trimmed);
  await clearPlaintextApiKeySetting();
  hooks.onStateChange?.();
  vscode.window.showInformationMessage(
    "Voice Soundboard: Cloud API key saved securely in VS Code SecretStorage.",
  );
  return true;
}

export async function clearApiKeyCommand(secrets?: vscode.SecretStorage): Promise<void> {
  const store = secrets ?? hooks.getSecrets?.();
  if (store) {
    await deleteStoredApiKey(store);
  }
  await clearPlaintextApiKeySetting();
  hooks.onStateChange?.();
  vscode.window.showInformationMessage("Voice Soundboard: Cloud API key cleared.");
}

export async function showDiagnosticsCommand(
  secrets?: vscode.SecretStorage,
  outputChannel?: vscode.OutputChannel,
): Promise<string> {
  const store = secrets ?? hooks.getSecrets?.();
  const secretKey = store ? await getStoredApiKey(store) : "";
  const isTrusted = vscode.workspace.isTrusted ?? true;
  const config = getConfig({ isTrusted, secretApiKey: secretKey });
  const diag = await collectBackendDiagnostics(config, { isTrusted });

  const lines = [
    "=== Voice Soundboard Diagnostics ===",
    `Timestamp: ${new Date().toISOString()}`,
    `Connection: ${isConnected() ? "Connected" : "Disconnected"}`,
    `Workspace Trust: ${diag.workspaceTrusted ? "Trusted" : "Untrusted (local subprocesses restricted)"}`,
    `Configured Backend: ${diag.backend}`,
    `Output Format: ${config.format}`,
    `Active Voice: ${resolveVoiceDisplayName(config.defaultVoice)}`,
    `Active Preset: ${activePresetName ?? "(none)"}`,
    `Speed: ${config.speed}x`,
    `Clean Markdown & Comments: ${config.cleanMarkdownAndComments ? "Enabled" : "Disabled"}`,
    `Cloud API Key (SecretStorage): ${diag.hasApiKey ? "Configured (redacted)" : "Not set"}`,
    `Python Executable: ${diag.pythonResolved ?? (diag.workspaceTrusted ? "Not detected" : "Skipped (untrusted workspace)")}`,
    `Python Version: ${diag.pythonVersion ?? "N/A"}`,
    `Kokoro ONNX Installed: ${diag.kokoroInstalled === null ? "N/A" : diag.kokoroInstalled ? "Yes" : "No"}`,
    `Loaded Voices: ${cachedVoices.length}`,
    `Loaded Presets: ${cachedPresets.length}`,
  ];

  const report = lines.join("\n");
  const channel = outputChannel ?? hooks.getOutputChannel?.();
  if (channel) {
    channel.appendLine(report);
    channel.show(true);
  }
  return report;
}

export async function showQuickMenu(): Promise<void> {
  const config = getConfig();
  const voiceLabel = resolveVoiceDisplayName(config.defaultVoice);
  const presetLabel = activePresetName
    ? activePresetName.charAt(0).toUpperCase() + activePresetName.slice(1)
    : "None";

  interface QuickMenuItem extends vscode.QuickPickItem {
    readonly commandId: string;
  }

  const items: QuickMenuItem[] = [
    {
      label: "$(megaphone) Speak Selection",
      description: "Read highlighted editor text aloud",
      commandId: "voiceSoundboard.speakSelection",
    },
    {
      label: "$(comment) Speak Text...",
      description: "Type or paste custom text to speak",
      commandId: "voiceSoundboard.speak",
    },
    {
      label: "$(debug-stop) Stop Speaking",
      description: "Interrupt active speech and playback",
      commandId: "voiceSoundboard.stop",
    },
    {
      label: "$(person) Switch Voice",
      description: `Current: ${voiceLabel}`,
      commandId: "voiceSoundboard.setVoice",
    },
    {
      label: "$(sliders) Switch Preset",
      description: `Current: ${presetLabel}`,
      commandId: "voiceSoundboard.setPreset",
    },
    {
      label: "$(file-code) Export Dialogue as WebVTT",
      description: "Synthesize multi-speaker dialogue to .vtt",
      commandId: "voiceSoundboard.exportDialogue",
    },
    {
      label: "$(layout-sidebar-left) Open Soundboard Panel",
      description: "Focus the Voice Soundboard sidebar view",
      commandId: "voiceSoundboard.togglePanel",
    },
    {
      label: "$(key) Set Cloud API Key (SecretStorage)",
      description: "Store cloud TTS key securely outside settings.json",
      commandId: "voiceSoundboard.setApiKey",
    },
    {
      label: "$(pulse) Backend Diagnostics",
      description: isConnected() ? "Connected — inspect backend health" : "Disconnected — inspect backend health",
      commandId: "voiceSoundboard.diagnostics",
    },
    {
      label: "$(refresh) Start / Reconnect Backend",
      description: "Re-check backend readiness and connect MCP server",
      commandId: "voiceSoundboard.reconnect",
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `Voice Soundboard (${isConnected() ? "Ready" : "Offline"} · ${voiceLabel})`,
    matchOnDescription: true,
  });

  if (picked) {
    await vscode.commands.executeCommand(picked.commandId);
  }
}
