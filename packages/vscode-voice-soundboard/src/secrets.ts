import * as vscode from "vscode";

export const OPENAI_API_KEY_SECRET = "voiceSoundboard.openaiApiKey";

export interface MigrationResult {
  readonly migrated: boolean;
  readonly apiKey: string;
}

/**
 * Retrieve the cloud API key stored in VS Code SecretStorage.
 */
export async function getStoredApiKey(secrets: vscode.SecretStorage): Promise<string> {
  const value = await secrets.get(OPENAI_API_KEY_SECRET);
  return (value ?? "").trim();
}

/**
 * Persist or clear the cloud API key in VS Code SecretStorage.
 */
export async function setStoredApiKey(
  secrets: vscode.SecretStorage,
  apiKey: string,
): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    await secrets.delete(OPENAI_API_KEY_SECRET);
    return;
  }
  await secrets.store(OPENAI_API_KEY_SECRET, trimmed);
}

/**
 * Delete the stored cloud API key from VS Code SecretStorage.
 */
export async function deleteStoredApiKey(secrets: vscode.SecretStorage): Promise<void> {
  await secrets.delete(OPENAI_API_KEY_SECRET);
}

/**
 * Clear any legacy plaintext `voiceSoundboard.openaiApiKey` from settings scopes.
 */
export async function clearPlaintextApiKeySetting(): Promise<boolean> {
  const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
  const inspected = cfg.inspect<string>("openaiApiKey");
  let cleared = false;

  const targets: Array<{ value: string | undefined; target: vscode.ConfigurationTarget }> = [
    { value: inspected?.globalValue, target: vscode.ConfigurationTarget.Global },
    { value: inspected?.workspaceValue, target: vscode.ConfigurationTarget.Workspace },
    { value: inspected?.workspaceFolderValue, target: vscode.ConfigurationTarget.WorkspaceFolder },
  ];

  for (const entry of targets) {
    if (typeof entry.value === "string" && entry.value.trim().length > 0) {
      try {
        await cfg.update("openaiApiKey", undefined, entry.target);
        cleared = true;
      } catch {
        // Best-effort clear (e.g., no workspace open for Workspace target)
      }
    }
  }

  return cleared;
}

/**
 * Migrate any legacy plaintext `voiceSoundboard.openaiApiKey` in settings.json
 * into VS Code SecretStorage and wipe the plaintext setting.
 */
export async function migratePlaintextApiKey(
  secrets: vscode.SecretStorage,
): Promise<MigrationResult> {
  const existingSecret = await getStoredApiKey(secrets);
  const cfg = vscode.workspace.getConfiguration("voiceSoundboard");
  const inspected = cfg.inspect<string>("openaiApiKey");

  const plaintext = (
    inspected?.globalValue ||
    inspected?.workspaceValue ||
    inspected?.workspaceFolderValue ||
    ""
  ).trim();

  if (!plaintext) {
    return { migrated: false, apiKey: existingSecret };
  }

  const effectiveKey = existingSecret || plaintext;
  if (!existingSecret) {
    await secrets.store(OPENAI_API_KEY_SECRET, plaintext);
  }
  await clearPlaintextApiKeySetting();

  return { migrated: true, apiKey: effectiveKey };
}
