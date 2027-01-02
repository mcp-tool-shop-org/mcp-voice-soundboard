import * as vscode from "vscode";
import * as path from "path";
import * as mcpClient from "./mcp/client.js";
import type { DialogueLineResult, DialoguePauseResult, DialogueResponse } from "./mcp/types.js";

export interface ExportDialogueResult {
  readonly uri: vscode.Uri;
  readonly result: DialogueResponse;
  readonly vtt: string;
}

/**
 * Format milliseconds into a WebVTT timestamp (`HH:MM:SS.mmm`).
 */
export function formatVttTime(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const millis = safeMs % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

/**
 * Convert a synthesized `DialogueResponse` into a valid WebVTT document.
 */
export function buildWebVtt(result: DialogueResponse): string {
  const lines: string[] = ["WEBVTT", ""];
  let currentMs = 0;

  for (const artifact of result.artifacts) {
    if (artifact.type === "line") {
      const line = artifact as DialogueLineResult;
      const startTime = formatVttTime(currentMs);
      const endTime = formatVttTime(currentMs + line.durationMs);
      lines.push(`${startTime} --> ${endTime}`);
      lines.push(`<v ${line.speaker}>${line.text}`);
      lines.push("");
      currentMs += line.durationMs;
    } else if (artifact.type === "pause") {
      const pause = artifact as DialoguePauseResult;
      currentMs += pause.durationMs;
    }
  }

  return lines.join("\n");
}

/**
 * Synthesize a multi-speaker dialogue script via MCP and save it as a `.vtt` file.
 */
export async function exportDialogueToVtt(
  script: string,
  cast?: Record<string, string>,
  speed?: number,
): Promise<ExportDialogueResult | undefined> {
  const trimmed = script.trim();
  if (!trimmed) return undefined;

  const result = await mcpClient.dialogue(trimmed, cast, speed);
  const vtt = buildWebVtt(result);

  const workspaceFolders = vscode.workspace.workspaceFolders;
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `dialogue-${timestamp}.vtt`;

  let saveUri: vscode.Uri;
  if (workspaceFolders && workspaceFolders.length > 0) {
    saveUri = vscode.Uri.file(path.join(workspaceFolders[0].uri.fsPath, filename));
  } else {
    const chosen = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(filename),
      filters: { WebVTT: ["vtt"], "All Files": ["*"] },
    });
    if (!chosen) return undefined;
    saveUri = chosen;
  }

  await vscode.workspace.fs.writeFile(saveUri, Buffer.from(vtt, "utf-8"));
  const doc = await vscode.workspace.openTextDocument(saveUri);
  await vscode.window.showTextDocument(doc);
  vscode.window.showInformationMessage(
    `Dialogue exported: ${path.basename(saveUri.fsPath)} (${result.lineCount} lines, ${(result.totalDurationMs / 1000).toFixed(1)}s)`,
  );

  return { uri: saveUri, result, vtt };
}
