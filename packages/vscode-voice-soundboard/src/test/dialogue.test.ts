import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Uri, window, workspace } from 'vscode';

vi.mock('../mcp/client.js', () => ({
  dialogue: vi.fn(),
}));

import * as mcpClient from '../mcp/client.js';
import { buildWebVtt, exportDialogueToVtt, formatVttTime } from '../dialogue.js';

describe('dialogue WebVTT helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
  });

  it('builds valid WebVTT cues respecting pauses', () => {
    const vtt = buildWebVtt({
      lineCount: 2,
      speakers: ['Alice', 'Bob'],
      cast: { Alice: 'af_jessica', Bob: 'bm_george' },
      artifacts: [
        { type: 'line', speaker: 'Alice', voice: 'af_jessica', text: 'Hello!', durationMs: 1500 },
        { type: 'pause', durationMs: 500 },
        { type: 'line', speaker: 'Bob', voice: 'bm_george', text: 'Hi Alice!', durationMs: 2000 },
      ],
      totalDurationMs: 4000,
    });

    expect(vtt).toContain('WEBVTT');
    expect(vtt).toContain('00:00:00.000 --> 00:00:01.500\n<v Alice>Hello!');
    expect(vtt).toContain('00:00:02.000 --> 00:00:04.000\n<v Bob>Hi Alice!');
    expect(formatVttTime(-10)).toBe('00:00:00.000');
  });

  it('writes WebVTT file via Save Dialog when no workspace folder is open', async () => {
    const targetUri = Uri.file('/tmp/custom.vtt');
    vi.mocked(window.showSaveDialog).mockResolvedValue(targetUri);
    vi.mocked(mcpClient.dialogue).mockResolvedValue({
      lineCount: 1,
      speakers: ['Alice'],
      cast: { Alice: 'af_jessica' },
      artifacts: [
        { type: 'line', speaker: 'Alice', voice: 'af_jessica', text: 'Hello!', durationMs: 1000 },
      ],
      totalDurationMs: 1000,
    });

    const exported = await exportDialogueToVtt('Alice: Hello!');
    expect(exported?.uri).toBe(targetUri);
    expect(workspace.fs.writeFile).toHaveBeenCalledWith(targetUri, expect.any(Buffer));
    expect(window.showTextDocument).toHaveBeenCalled();
  });

  it('returns undefined cleanly when user cancels Save Dialog', async () => {
    vi.mocked(window.showSaveDialog).mockResolvedValue(undefined);
    vi.mocked(mcpClient.dialogue).mockResolvedValue({
      lineCount: 1,
      speakers: ['Alice'],
      cast: { Alice: 'af_jessica' },
      artifacts: [
        { type: 'line', speaker: 'Alice', voice: 'af_jessica', text: 'Hello!', durationMs: 1000 },
      ],
      totalDurationMs: 1000,
    });

    const exported = await exportDialogueToVtt('Alice: Hello!');
    expect(exported).toBeUndefined();
    expect(workspace.fs.writeFile).not.toHaveBeenCalled();
  });
});
