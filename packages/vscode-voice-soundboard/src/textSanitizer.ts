export interface SanitizeSpeechOptions {
  /** When false, returns trimmed raw text untouched. */
  readonly stripSyntax: boolean;
  /** Optional VS Code document languageId (e.g., 'markdown', 'typescript', 'python'). */
  readonly languageId?: string;
}

const HASH_COMMENT_LANGUAGES = new Set([
  "python",
  "shellscript",
  "bash",
  "sh",
  "yaml",
  "yml",
  "toml",
  "ruby",
  "perl",
  "r",
  "powershell",
  "dockerfile",
  "makefile",
]);

const DASH_COMMENT_LANGUAGES = new Set(["sql", "lua", "haskell", "elm", "ada"]);

function stripHtmlTagsOnce(input: string): string {
  let result = "";
  let i = 0;

  while (i < input.length) {
    if (input[i] === "<") {
      const next = input[i + 1];
      const isTagStart =
        next !== undefined &&
        ((next >= "a" && next <= "z") ||
          (next >= "A" && next <= "Z") ||
          next === "/" ||
          next === "!");

      if (isTagStart) {
        const closeIdx = input.indexOf(">", i + 1);
        if (closeIdx !== -1) {
          const nestedOpen = input.indexOf("<", i + 1);
          if (nestedOpen !== -1 && nestedOpen < closeIdx) {
            result += input.slice(i, nestedOpen);
            i = nestedOpen;
            continue;
          }
          i = closeIdx + 1;
          continue;
        }
      }
    }

    result += input[i];
    i += 1;
  }

  return result;
}

/**
 * Strip HTML/XML angle-bracket tags cleanly to fixed point (linear scanner,
 * no regex backtracking, handles nested reconstructions such as `<scr<script>ipt>`).
 */
export function stripHtmlTags(input: string): string {
  let current = input;
  let previous: string;
  do {
    previous = current;
    current = stripHtmlTagsOnce(current);
  } while (current !== previous);
  return current;
}

/**
 * Clean Markdown syntax and code-comment/docstring markers from selected text
 * so TTS reads prose naturally without voicing punctuation noise.
 */
export function prepareTextForSpeech(raw: string, options: SanitizeSpeechOptions): string {
  const trimmed = raw.trim();
  if (!trimmed || !options.stripSyntax) {
    return trimmed;
  }

  const lang = (options.languageId ?? "").toLowerCase();
  const isMarkdown = lang === "markdown" || lang === "mdx";
  const allowHashComments = !isMarkdown && (lang === "" || HASH_COMMENT_LANGUAGES.has(lang));
  const allowDashComments = DASH_COMMENT_LANGUAGES.has(lang);

  let text = trimmed.replace(/\r\n?/g, "\n");

  // Strip fenced code block markers (```lang ... ``` or ~~~)
  text = text.replace(/^[ \t]*(?:```|~~~)[a-zA-Z0-9_+-]*[ \t]*$/gm, "");

  // Strip Python / triple-quoted docstring delimiters
  text = text.replace(/^[ \t]*(?:[rRuUfFbB]{0,2})(?:"""|''')[ \t]*/gm, "");
  text = text.replace(/[ \t]*(?:"""|''')[ \t]*$/gm, "");

  // Strip block comment opening/closing tokens (/**, /*, */)
  text = text.replace(/\/\*\*+/g, "");
  text = text.replace(/\/\*/g, "");
  text = text.replace(/\*\//g, "");

  const cleanedLines = text.split("\n").map((line) => {
    let out = line.trim();

    // Horizontal rules
    if (/^(?:[-*_]\s*){3,}$/.test(out)) {
      return "";
    }

    // Line comment prefixes: ///, //!, //
    out = out.replace(/^\/\/[/!]?\s?/, "");

    // Leading docblock asterisk (* text) — avoid eating bold (**text**)
    out = out.replace(/^\*(?!\*)\s?/, "");

    // Dash comments (-- comment) in SQL/Lua/Haskell
    if (allowDashComments) {
      out = out.replace(/^--\s?/, "");
    }

    // Markdown headings vs hash comments
    if (isMarkdown || /^#{1,6}\s+/.test(out)) {
      if (isMarkdown) {
        out = out.replace(/^#{1,6}\s+/, "");
      } else if (allowHashComments) {
        out = out.replace(/^#+\s?/, "");
      }
    }

    // Markdown blockquotes
    out = out.replace(/^(?:>\s?)+/, "");

    // Markdown unordered / ordered list bullets
    out = out.replace(/^[-*+]\s+/, "");
    out = out.replace(/^\d+[.)]\s+/, "");

    // Readable JSDoc / TSDoc tags
    out = out.replace(/^@param\s+(?:\{[^}]+\}\s+)?(\w+)\s*[-–—:]?\s*/i, "Parameter $1: ");
    out = out.replace(/^@returns?\s+(?:\{[^}]+\}\s+)?/i, "Returns: ");
    out = out.replace(/^@throws?\s+(?:\{[^}]+\}\s+)?/i, "Throws: ");
    out = out.replace(/^@deprecated\s*/i, "Deprecated: ");
    out = out.replace(/^@example\s*/i, "Example: ");

    // Markdown images ![alt](url) -> alt, links [text](url) -> text
    out = out.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1");
    out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

    // Inline code backticks
    out = out.replace(/`+([^`]+)`+/g, "$1");

    // Bold, italic, strikethrough
    out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
    out = out.replace(/__([^_]+)__/g, "$1");
    out = out.replace(/~~([^~]+)~~/g, "$1");
    out = out.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,!?;:])/g, "$1$2");
    out = out.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,!?;:])/g, "$1$2");

    // Simple & nested HTML tags (fixed-point non-regex scanner)
    out = stripHtmlTags(out);

    return out.trim();
  });

  const joined = cleanedLines
    .filter((l) => l.length > 0)
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();

  return joined.length > 0 ? joined : trimmed;
}
