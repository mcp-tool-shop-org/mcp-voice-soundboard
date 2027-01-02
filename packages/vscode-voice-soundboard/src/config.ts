import * as vscode from "vscode";

export interface ExtensionConfig {
  defaultVoice: string;
  speed: number;
  backend: "mock" | "python" | "http";
  autoStart: boolean;
  format: "wav" | "mp3" | "ogg";
  cleanMarkdownAndComments: boolean;
  openaiApiKey: string;
  pythonPath: string;
}

export interface GetConfigOptions {
  /** Override Workspace Trust check (defaults to `vscode.workspace.isTrusted ?? true`). */
  readonly isTrusted?: boolean;
  /** API key retrieved from VS Code SecretStorage (takes precedence over deprecated setting). */
  readonly secretApiKey?: string;
}

export interface SafePythonPathResult {
  readonly pythonPath: string;
  readonly blockedWorkspacePath: boolean;
}

/**
 * Resolve `voiceSoundboard.pythonPath` safely with respect to Workspace Trust.
 * In untrusted workspaces, workspace- or folder-scoped `pythonPath` settings are ignored.
 */
export function resolveSafePythonPath(
  cfg: vscode.WorkspaceConfiguration,
  isTrusted: boolean,
): SafePythonPathResult {
  if (isTrusted) {
    return {
      pythonPath: (cfg.get<string>("pythonPath", "") ?? "").trim(),
      blockedWorkspacePath: false,
    };
  }

  const inspected = typeof cfg.inspect === "function" ? cfg.inspect<string>("pythonPath") : undefined;
  const workspaceDefined = Boolean(
    inspected?.workspaceValue?.trim() || inspected?.workspaceFolderValue?.trim(),
  );
  const globalOnly = (inspected?.globalValue ?? "").trim();

  return {
    pythonPath: globalOnly,
    blockedWorkspacePath: workspaceDefined,
  };
}

export function getConfig(options: GetConfigOptions = {}): ExtensionConfig {
  const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
  const isTrusted = options.isTrusted ?? vscode.workspace.isTrusted ?? true;
  const { pythonPath } = resolveSafePythonPath(cfg, isTrusted);
  const settingApiKey = (cfg.get<string>("openaiApiKey", "") ?? "").trim();
  const openaiApiKey =
    options.secretApiKey !== undefined && options.secretApiKey.trim().length > 0
      ? options.secretApiKey.trim()
      : settingApiKey;

  return {
    defaultVoice: cfg.get<string>("defaultVoice", "bm_george"),
    speed: cfg.get<number>("speed", 1.0),
    backend: cfg.get<"mock" | "python" | "http">("backend", "python"),
    autoStart: cfg.get<boolean>("autoStart", true),
    format: cfg.get<"wav" | "mp3" | "ogg">("format", "wav"),
    cleanMarkdownAndComments: cfg.get<boolean>("cleanMarkdownAndComments", true),
    openaiApiKey,
    pythonPath,
  };
}
