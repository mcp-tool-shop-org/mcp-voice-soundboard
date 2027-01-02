import { describe, it, expect } from 'vitest';
import { prepareTextForSpeech } from '../textSanitizer.js';

describe('prepareTextForSpeech', () => {
  it('passes through trimmed text unchanged when stripSyntax is false', () => {
    expect(
      prepareTextForSpeech('  ## **Hello** // `world`  ', { stripSyntax: false }),
    ).toBe('## **Hello** // `world`');
  });

  it('strips Markdown headings, links, images, bold/italic, inline code, lists, and fences', () => {
    const md = [
      '# Getting Started',
      '',
      '> Welcome to **Voice Soundboard** (`v1.1.0`)!',
      '',
      '- Read [the guide](https://example.com) and see ![icon](icon.png).',
      '1. Run `npm test` for *fast* verification.',
      '---',
      '```bash',
      'echo hello',
      '```',
    ].join('\n');

    expect(prepareTextForSpeech(md, { stripSyntax: true, languageId: 'markdown' })).toBe(
      'Getting Started Welcome to Voice Soundboard (v1.1.0)! Read the guide and see icon. Run npm test for fast verification. echo hello',
    );
  });

  it('cleans TypeScript JSDoc and line comments cleanly', () => {
    const ts = [
      '/**',
      ' * Synthesizes speech from **input** text.',
      ' * @param {string} text - The text to read aloud.',
      ' * @returns {Promise<void>} Resolves once audio starts.',
      ' */',
      '// Trailing note',
    ].join('\n');

    expect(prepareTextForSpeech(ts, { stripSyntax: true, languageId: 'typescript' })).toBe(
      'Synthesizes speech from input text. Parameter text: The text to read aloud. Returns: Resolves once audio starts. Trailing note',
    );
  });

  it('cleans Python comments and triple-quoted docstrings', () => {
    const py = [
      '"""Load the Kokoro voice pipeline.',
      'Returns the active model handle."""',
      '# Local offline fallback',
    ].join('\n');

    expect(prepareTextForSpeech(py, { stripSyntax: true, languageId: 'python' })).toBe(
      'Load the Kokoro voice pipeline. Returns the active model handle. Local offline fallback',
    );
  });

  it('cleans SQL dash comments', () => {
    expect(
      prepareTextForSpeech('-- Select active voices\n-- Ordered by language', {
        stripSyntax: true,
        languageId: 'sql',
      }),
    ).toBe('Select active voices Ordered by language');
  });

  it('falls back to raw text when selection consists solely of stripped symbols', () => {
    expect(prepareTextForSpeech('---', { stripSyntax: true, languageId: 'markdown' })).toBe('---');
  });
});
