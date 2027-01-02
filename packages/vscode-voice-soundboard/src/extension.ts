import * as vscode from "vscode";
import { startServer, stopServer, isConnected } from "./mcp/lifecycle.js";
import { getConfig } from "./config.js";
import { ensureBackendReady } from "./setup.js";
import { getStoredApiKey, migratePlaintextApiKey } from "./secrets.js";
import {
  speakText,
  speakSelection,
  stopSpeaking,
  setVoice,
  setPreset,
  togglePanel,
  exportDialogueCommand,
  showQuickMenu,
  setApiKeyCommand,
  clearApiKeyCommand,
  showDiagnosticsCommand,
  refreshVoiceCache,
  resolveVoiceDisplayName,
  getActivePresetName,
  setActivePresetName,
  setCommandHooks,
} from "./commands.js";
import { SidebarProvider } from "./views/SidebarProvider.js";

export type StatusBarState = "connecting" | "ready" | "speaking" | "offline" | "setup" | "untrusted";

export interface StatusBarPresentation {
  readonly text: string;
  readonly tooltip: string;
  readonly accessibilityLabel: string;
}

let statusBarItem: vscode.StatusBarItem | undefined;
let outputChannel: vscode.OutputChannel | undefined;
let currentState: StatusBarState = "offline";

/**
 * Pure status bar presentation formatter with WCAG 2.2 AA screen-reader label
 * reflecting connection state, active voice, and active preset.
 */
export function formatStatusBarState(
  state: StatusBarState,
  voiceDisplay: string,
  presetName?: string,
): StatusBarPresentation {
  const presetSuffix = presetName ? `, preset ${presetName}` : "";

  switch (state) {
    case "connecting":
      return {
        text: "$(loading~spin) Soundboard",
        tooltip: `Voice Soundboard: Connecting... (Voice: ${voiceDisplay}${presetSuffix})`,
        accessibilityLabel: `Voice Soundboard: Connecting, active voice ${voiceDisplay}${presetSuffix}`,
      };
    case "speaking":
      return {
        text: "$(pulse) Soundboard",
        tooltip: `Voice Soundboard: Speaking — click for Quick Menu (Voice: ${voiceDisplay}${presetSuffix})`,
        accessibilityLabel: `Voice Soundboard: Speaking with voice ${voiceDisplay}${presetSuffix}`,
      };
    case "ready":
      return {
        text: "$(unmute) Soundboard",
        tooltip: `Voice Soundboard: Ready — click for Quick Menu (Voice: ${voiceDisplay}${presetSuffix})`,
        accessibilityLabel: `Voice Soundboard: Ready, active voice ${voiceDisplay}${presetSuffix}`,
      };
    case "setup":
      return {
        text: "$(gear) Soundboard",
        tooltip: "Voice Soundboard: Setup required — click for Quick Menu",
        accessibilityLabel: "Voice Soundboard: Setup required, click to open Quick Menu",
      };
    case "untrusted":
      return {
        text: "$(shield) Soundboard",
        tooltip: "Voice Soundboard: Paused in untrusted workspace — grant Workspace Trust to enable",
        accessibilityLabel:
          "Voice Soundboard: Paused in untrusted workspace, grant Workspace Trust to enable local voice synthesis",
      };
    case "offline":
    default:
      return {
        text: "$(mute) Soundboard",
        tooltip: `Voice Soundboard: Offline — click for Quick Menu (Voice: ${voiceDisplay}${presetSuffix})`,
        accessibilityLabel: `Voice Soundboard: Offline, active voice ${voiceDisplay}${presetSuffix}`,
      };
  }
}

function applyStatusBar(state: StatusBarState): void {
  currentState = state;
  if (!statusBarItem) return;
  const config = getConfig();
  const voiceDisplay = resolveVoiceDisplayName(config.defaultVoice);
  const presentation = formatStatusBarState(state, voiceDisplay, getActivePresetName());
  statusBarItem.text = presentation.text;
  statusBarItem.tooltip = presentation.tooltip;
  statusBarItem.accessibilityInformation = {
    label: presentation.accessibilityLabel,
    role: "status",
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("Voice Soundboard");
  context.subscriptions.push(outputChannel);

  // Status bar with WCAG 2.2 AA accessibility metadata + Quick Menu command
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = "voiceSoundboard.showQuickMenu";
  applyStatusBar("connecting");
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Sidebar webview provider
  const sidebarProvider = new SidebarProvider(context.extensionUri, {
    onVoiceChanged: () => applyStatusBar(currentState),
    onPresetChanged: (preset) => setActivePresetName(preset),
    onSpeakingChanged: (speaking) => {
      if (isConnected()) {
        applyStatusBar(speaking ? "speaking" : "ready");
      }
    },
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("voiceSoundboard.sidebar", sidebarProvider),
  );

  // Migrate legacy plaintext API key in settings.json into VS Code SecretStorage
  let secretApiKey = "";
  if (context.secrets) {
    try {
      const migrated = await migratePlaintextApiKey(context.secrets);
      secretApiKey = migrated.apiKey;
      if (migrated.migrated) {
        vscode.window.showInformationMessage(
          "Voice Soundboard: Migrated your Cloud API key from settings.json into VS Code SecretStorage.",
        );
      }
    } catch {
      secretApiKey = await getStoredApiKey(context.secrets).catch(() => "");
    }
  }

  const connectBackend = async (interactiveTrustPrompt: boolean): Promise<void> => {
    const isTrusted = vscode.workspace.isTrusted ?? true;
    const activeSecret = context.secrets ? await getStoredApiKey(context.secrets) : secretApiKey;
    const config = getConfig({ isTrusted, secretApiKey: activeSecret });

    if (!isTrusted) {
      applyStatusBar("untrusted");
      sidebarProvider.notifyUntrusted(
        "Local TTS subprocess startup and workspace pythonPath are disabled in untrusted workspaces. Grant Workspace Trust to enable Voice Soundboard.",
      );
      if (interactiveTrustPrompt) {
        await ensureBackendReady(config, { isTrusted: false });
      }
      return;
    }

    applyStatusBar("connecting");
    try {
      const setup = await ensureBackendReady(config, { isTrusted: true });

      if (!setup.ready) {
        applyStatusBar(setup.untrustedBlocked ? "untrusted" : "setup");
        sidebarProvider.notifySetupRequired(
          setup.message || "TTS backend setup required",
          setup.backend,
        );
        return;
      }

      const resolvedConfig = { ...config, backend: setup.backend };
      await stopServer();
      await startServer(resolvedConfig, { isTrusted: true });
      applyStatusBar("ready");
      await refreshVoiceCache();
      sidebarProvider.notifyConnected();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      applyStatusBar("offline");
      vscode.window.showErrorMessage(`Voice Soundboard: Failed to start — ${msg}`);
    }
  };

  setCommandHooks({
    onStateChange: () => {
      applyStatusBar(currentState);
      sidebarProvider.notifyConfigChanged();
    },
    onReconnectRequested: () => connectBackend(true),
    getSecrets: () => context.secrets,
    getOutputChannel: () => outputChannel!,
  });

  // Register 100% of package.json contributed commands
  context.subscriptions.push(
    vscode.commands.registerCommand("voiceSoundboard.speak", speakText),
    vscode.commands.registerCommand("voiceSoundboard.speakSelection", speakSelection),
    vscode.commands.registerCommand("voiceSoundboard.stop", stopSpeaking),
    vscode.commands.registerCommand("voiceSoundboard.setVoice", setVoice),
    vscode.commands.registerCommand("voiceSoundboard.setPreset", setPreset),
    vscode.commands.registerCommand("voiceSoundboard.togglePanel", togglePanel),
    vscode.commands.registerCommand("voiceSoundboard.exportDialogue", exportDialogueCommand),
    vscode.commands.registerCommand("voiceSoundboard.showQuickMenu", showQuickMenu),
    vscode.commands.registerCommand("voiceSoundboard.setApiKey", async () => {
      const saved = await setApiKeyCommand(context.secrets);
      if (saved && getConfig().backend === "http") {
        await connectBackend(true);
      }
    }),
    vscode.commands.registerCommand("voiceSoundboard.clearApiKey", () =>
      clearApiKeyCommand(context.secrets),
    ),
    vscode.commands.registerCommand("voiceSoundboard.diagnostics", () =>
      showDiagnosticsCommand(context.secrets, outputChannel),
    ),
    vscode.commands.registerCommand("voiceSoundboard.reconnect", () => connectBackend(true)),
  );

  // Refresh status bar & sidebar whenever user edits voiceSoundboard settings
  if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("voiceSoundboard")) {
          applyStatusBar(currentState);
          sidebarProvider.notifyConfigChanged();
        }
      }),
    );
  }

  // Automatically connect once user grants Workspace Trust (if autoStart is enabled)
  if (typeof vscode.workspace.onDidGrantWorkspaceTrust === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (getConfig({ isTrusted: true }).autoStart) {
          void connectBackend(false);
        }
      }),
    );
  }

  // Auto-start (strictly gated by Workspace Trust)
  const initialTrusted = vscode.workspace.isTrusted ?? true;
  const initialConfig = getConfig({ isTrusted: initialTrusted, secretApiKey });
  if (!initialTrusted) {
    applyStatusBar("untrusted");
    sidebarProvider.notifyUntrusted(
      "Local TTS subprocess startup and workspace pythonPath are disabled in untrusted workspaces. Grant Workspace Trust to enable Voice Soundboard.",
    );
  } else if (initialConfig.autoStart) {
    await connectBackend(false);
  } else {
    applyStatusBar("offline");
  }
}

export async function deactivate(): Promise<void> {
  await stopServer();
}
