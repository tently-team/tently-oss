/**
 * Document text extraction for `POST /v1/decisions/import`.
 *
 * Turns an uploaded file's bytes into plain text so the decision miner can read
 * it. Ephemeral by construction (CLAUDE.md §6): the caller holds the buffer only
 * for the duration of the request and never persists it or the extracted text —
 * only the decisions the user confirms are stored.
 *
 * Supported: `.txt`/`.md` (UTF-8), `.docx` (mammoth), `.pdf` (pdfjs-dist legacy
 * Node build). Legacy `.doc` (pre-2007 binary Word) is intentionally unsupported.
 */
import mammoth from 'mammoth';

/** Extensions we can extract text from. */
const SUPPORTED_EXTENSIONS = ['txt', 'md', 'markdown', 'text', 'docx', 'pdf'] as const;

/** Thrown when the file's type isn't one we can parse — mapped to a 415. */
export class UnsupportedDocTypeError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'UnsupportedDocTypeError';
  }
}

/** Thrown when a file of a supported type can't be parsed — mapped to a 422. */
export class DocParseError extends Error {
  constructor(
    readonly detail: string,
    options?: { cause?: unknown },
  ) {
    super(detail, options);
    this.name = 'DocParseError';
  }
}

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
}

/** Extract text from a PDF via pdfjs-dist's legacy Node build (no DOM worker). */
async function extractPdf(buffer: Buffer): Promise<string> {
  // Legacy build is the Node-safe one; the default entry expects a browser.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    // Node has no system fonts we want pdfjs reaching for.
    useSystemFonts: false,
  });
  const doc = await loadingTask.promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const line = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .trim();
      if (line) pages.push(line);
    }
    return pages.join('\n\n');
  } finally {
    await loadingTask.destroy();
  }
}

/**
 * Extract plain text from an uploaded document. Throws {@link UnsupportedDocTypeError}
 * for a type we can't parse and {@link DocParseError} when a supported file fails
 * to parse.
 */
export async function extractDocText(buffer: Buffer, filename: string): Promise<string> {
  const ext = extensionOf(filename);
  if (!SUPPORTED_EXTENSIONS.includes(ext as (typeof SUPPORTED_EXTENSIONS)[number])) {
    throw new UnsupportedDocTypeError(
      `Unsupported file type ".${ext || '(none)'}". Upload a PDF, Word (.docx), text, or Markdown file.`,
    );
  }

  try {
    if (ext === 'docx') {
      const { value } = await mammoth.extractRawText({ buffer });
      return value.trim();
    }
    if (ext === 'pdf') {
      return (await extractPdf(buffer)).trim();
    }
    // txt / md / markdown / text
    return buffer.toString('utf8').trim();
  } catch (err) {
    if (err instanceof UnsupportedDocTypeError) throw err;
    // Keep the user-facing detail generic — pdfjs/mammoth internals stay off the
    // 422 body. The raw error rides as `cause` for server-side logging.
    throw new DocParseError(
      `Could not read the ${ext.toUpperCase()} file. It may be corrupt or password-protected.`,
      { cause: err },
    );
  }
}
