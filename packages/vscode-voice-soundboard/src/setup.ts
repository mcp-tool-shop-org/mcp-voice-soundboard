import * as vscode from "vscode";
import { execFile } from "child_process";
import type { ExtensionConfig } from "./config.js";

export interface SetupResult {
  backend: "python" | "http" | "mock";
  ready: boolean;
  message?: string;
  untrustedBlocked?: boolean;
}

export interface EnsureBackendOptions {
  /** Override Workspace Trust check (defaults to `vscode.workspace.isTrusted ?? true`). */
  readonly isTrusted?: boolean;
}

export interface PythonCandidate {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly display: string;
}

export interface BackendDiagnostics {
  readonly workspaceTrusted: boolean;
  readonly backend: ExtensionConfig["backend"];
  readonly hasApiKey: boolean;
  readonly pythonResolved: string | null;
  readonly pythonVersion: string | null;
  readonly kokoroInstalled: boolean | null;
}

/**
 * Parse a configured python executable path into a safe `execFile` candidate
 * (zero shell interpolation; rejects control characters).
 */
export function parsePythonCandidate(configPath: string): PythonCandidate | null {
  const trimmed = configPath.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return null;
  }
  if (/^py(?:\.exe)?\s+-3$/i.test(trimmed)) {
    return { command: "py", prefixArgs: ["-3"], display: "py -3" };
  }
  return { command: trimmed, prefixArgs: [], display: trimmed };
}

function getDefaultPythonCandidates(): PythonCandidate[] {
  if (process.platform === "win32") {
    return [
      { command: "python", prefixArgs: [], display: "python" },
      { command: "python3", prefixArgs: [], display: "python3" },
      { command: "py", prefixArgs: ["-3"], display: "py -3" },
    ];
  }
  return [
    { command: "python3", prefixArgs: [], display: "python3" },
    { command: "python", prefixArgs: [], display: "python" },
  ];
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeout: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** Find a working Python 3 binary using shell-free `execFile`. */
export async function findPython(
  configPath: string,
): Promise<{ candidate: PythonCandidate; version: string } | null> {
  const candidates: PythonCandidate[] = [];
  if (configPath.trim()) {
    const parsed = parsePythonCandidate(configPath);
    if (parsed) candidates.push(parsed);
  } else {
    candidates.push(...getDefaultPythonCandidates());
  }

  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await runExecFile(
        candidate.command,
        [...candidate.prefixArgs, "--version"],
        5000,
      );
      const combined = `${stdout}\n${stderr}`.trim();
      if (combined.includes("Python 3")) {
        return { candidate, version: combined.split(/\r?\n/)[0]?.trim() || combined };
      }
    } catch {
      // candidate not found, try next
    }
  }
  return null;
}

/** Check if voice-soundboard[kokoro] is installed using shell-free `execFile`. */
export async function checkKokoroInstalled(candidate: PythonCandidate): Promise<boolean> {
  try {
    const { stdout } = await runExecFile(
      candidate.command,
      [...candidate.prefixArgs, "-c", "import kokoro_onnx; print('ok')"],
      10000,
    );
    return stdout.includes("ok");
  } catch {
    return false;
  }
}

/** Run pip install in a VS Code terminal. */
function installKokoroInTerminal(candidate: PythonCandidate): void {
  const terminal = vscode.window.createTerminal("Voice Soundboard Setup");
  terminal.show();
  const cmdDisplay =
    candidate.command.includes(" ") && candidate.prefixArgs.length === 0
      ? `"${candidate.command}"`
      : candidate.display;
  terminal.sendText(`${cmdDisplay} -m pip install "voice-soundboard[kokoro]"`);
}

/**
 * Collect read-only backend diagnostics (never returns or logs secret values).
 */
export async function collectBackendDiagnostics(
  config: ExtensionConfig,
  options: EnsureBackendOptions = {},
): Promise<BackendDiagnostics> {
  const workspaceTrusted = options.isTrusted ?? vscode.workspace.isTrusted ?? true;
  if (!workspaceTrusted) {
    return {
      workspaceTrusted: false,
      backend: config.backend,
      hasApiKey: Boolean(config.openaiApiKey),
      pythonResolved: null,
      pythonVersion: null,
      kokoroInstalled: null,
    };
  }

  const py = await findPython(config.pythonPath);
  const kokoroInstalled = py ? await checkKokoroInstalled(py.candidate) : null;

  return {
    workspaceTrusted: true,
    backend: config.backend,
    hasApiKey: Boolean(config.openaiApiKey),
    pythonResolved: py?.candidate.display ?? null,
    pythonVersion: py?.version ?? null,
    kokoroInstalled,
  };
}

/**
 * Ensure the TTS backend is ready. Guides the user through setup if needed.
 * Enforces VS Code Workspace Trust before spawning any local subprocesses.
 */
export async function ensureBackendReady(
  config: ExtensionConfig,
  options: EnsureBackendOptions = {},
): Promise<SetupResult> {
  const isTrusted = options.isTrusted ?? vscode.workspace.isTrusted ?? true;

  // Enforce Workspace Trust before spawning any local MCP/Python subprocesses
  if (!isTrusted) {
    const action = await vscode.window.showWarningMessage(
      "Voice Soundboard: Local TTS server startup and workspace pythonPath are paused in untrusted workspaces. Grant Workspace Trust to enable voice synthesis.",
      "Manage Workspace Trust",
    );
    if (action === "Manage Workspace Trust") {
      await vscode.commands.executeCommand("workbench.trust.manage");
    }
    return {
      backend: config.backend,
      ready: false,
      untrustedBlocked: true,
      message: "Workspace is untrusted — grant Workspace Trust to start the local TTS server.",
    };
  }

  // If user explicitly chose mock, respect it
  if (config.backend === "mock") {
    return { backend: "mock", ready: true };
  }

  // HTTP backend — requires an API key (stored in SecretStorage)
  if (config.backend === "http") {
    if (config.openaiApiKey) {
      return { backend: "http", ready: true };
    }
    const action = await vscode.window.showWarningMessage(
      "Voice Soundboard: HTTP backend requires a Cloud API key. Store it securely in VS Code SecretStorage, or switch to the free local Python backend.",
      "Set API Key (SecretStorage)",
      "Use Python Instead",
      "Use Mock",
    );
    if (action === "Set API Key (SecretStorage)") {
      await vscode.commands.executeCommand("voiceSoundboard.setApiKey");
      return { backend: "http", ready: false, message: "Waiting for API key configuration" };
    }
    if (action === "Use Python Instead") {
      await vscode.workspace.getConfiguration("voiceSoundboard").update("backend", "python", true);
      // Fall through to Python setup below
    } else if (action === "Use Mock") {
      await vscode.workspace.getConfiguration("voiceSoundboard").update("backend", "mock", true);
      return { backend: "mock", ready: true };
    } else {
      return { backend: "http", ready: false, message: "API key required" };
    }
  }

  // Python backend — detect Python and kokoro
  const python = await findPython(config.pythonPath);

  if (!python) {
    const action = await vscode.window.showWarningMessage(
      "Voice Soundboard: Python 3 not found. Install Python for free local TTS, or configure a Cloud API key.",
      "Install Python",
      "Set API Key (SecretStorage)",
      "Use Mock",
    );
    if (action === "Install Python") {
      vscode.env.openExternal(vscode.Uri.parse("https://www.python.org/downloads/"));
      return { backend: "python", ready: false, message: "Install Python 3, then reload VS Code" };
    }
    if (action === "Set API Key (SecretStorage)") {
      await vscode.workspace.getConfiguration("voiceSoundboard").update("backend", "http", true);
      await vscode.commands.executeCommand("voiceSoundboard.setApiKey");
      return { backend: "http", ready: false, message: "Set your API key in SecretStorage" };
    }
    if (action === "Use Mock") {
      await vscode.workspace.getConfiguration("voiceSoundboard").update("backend", "mock", true);
      return { backend: "mock", ready: true };
    }
    return { backend: "python", ready: false, message: "Python 3 required" };
  }

  // Python found — check for kokoro
  const hasKokoro = await checkKokoroInstalled(python.candidate);

  if (!hasKokoro) {
    const action = await vscode.window.showInformationMessage(
      "Voice Soundboard: Installing local TTS engine (Kokoro). This is a one-time ~100MB download.",
      "Install Now",
      "Skip (Use Mock)",
    );
    if (action === "Install Now") {
      installKokoroInTerminal(python.candidate);
      return {
        backend: "python",
        ready: false,
        message: "Installing Kokoro TTS... Reload VS Code when the terminal finishes.",
      };
    }
    if (action === "Skip (Use Mock)") {
      await vscode.workspace.getConfiguration("voiceSoundboard").update("backend", "mock", true);
      return { backend: "mock", ready: true };
    }
    return { backend: "python", ready: false, message: "Kokoro TTS package required" };
  }

  // Everything ready
  return { backend: "python", ready: true };
}
