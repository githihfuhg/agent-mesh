import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import type { ResolvedAttachment } from "./types.ts";

const MAX_ATTACHMENTS = 16;
const DEFAULT_MAX_TEXT_BYTES = 24 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".heic": "image/heic",
};

const FILE_MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
  ".py": "text/x-python",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".cs": "text/x-csharp",
  ".java": "text/x-java",
  ".sh": "text/x-shellscript",
  ".sql": "application/sql",
  ".csv": "text/csv",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
};

const CODEX_RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function classifyAttachment(filePath: string): { kind: "image" | "file"; mimeType: string } {
  const ext = extname(filePath).toLowerCase();
  if (ext in IMAGE_MIME_BY_EXT) {
    return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext]! };
  }
  return {
    kind: "file",
    mimeType: FILE_MIME_BY_EXT[ext] ?? "application/octet-stream",
  };
}

export function isCodexNativeImage(attachment: ResolvedAttachment): boolean {
  // Codex CLI's `-i`/`--image` splits comma-separated lists, so skip paths containing commas.
  return (
    attachment.kind === "image" &&
    !attachment.path.includes(",") &&
    CODEX_RASTER_IMAGE_EXTS.has(extname(attachment.path).toLowerCase())
  );
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function resolveAttachments(
  rawPaths: string[] | undefined,
  baseCwd: string,
): ResolvedAttachment[] {
  if (!rawPaths || rawPaths.length === 0) return [];
  const base = resolve(baseCwd);
  const seen = new Set<string>();
  const resolved: ResolvedAttachment[] = [];

  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const absPath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed);
    if (!existsSync(absPath)) {
      throw new Error(`Attachment not found: ${trimmed} (resolved: ${absPath})`);
    }
    const realPath = tryRealpath(absPath);
    if (seen.has(realPath)) continue;

    const st = statSync(realPath);
    if (!st.isFile()) {
      throw new Error(`Attachment must be a file, not a directory: ${trimmed}`);
    }

    if (resolved.length >= MAX_ATTACHMENTS) {
      throw new Error(`Too many attachments (max ${MAX_ATTACHMENTS}).`);
    }

    seen.add(realPath);
    const { kind, mimeType } = classifyAttachment(realPath);
    resolved.push({
      path: absPath,
      originalPath: trimmed,
      kind,
      mimeType,
      sizeBytes: st.size,
    });
  }

  return resolved;
}

function isInsideDir(filePath: string, dirPath: string): boolean {
  const rel = relative(tryRealpath(dirPath), tryRealpath(filePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function collectExternalAttachmentDirs(
  attachments: ResolvedAttachment[] | undefined,
  cwd: string,
): string[] {
  if (!attachments || attachments.length === 0) return [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const att of attachments) {
    if (isInsideDir(att.path, cwd)) continue;
    const parent = dirname(tryRealpath(att.path));
    if (!seen.has(parent)) {
      seen.add(parent);
      dirs.push(parent);
    }
  }
  return dirs;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isLikelyTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/toml" ||
    mimeType === "application/xml" ||
    mimeType === "application/sql"
  );
}

function readBoundedBytes(
  filePath: string,
  maxBytes: number,
): { data: Buffer; truncated: boolean } | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const toRead = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const truncated = offset > maxBytes || st.size > maxBytes;
    return { data: buf.subarray(0, Math.min(offset, maxBytes)), truncated };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function formatAttachmentsPromptBlock(
  attachments: ResolvedAttachment[] | undefined,
  opts?: { inlineTextFiles?: boolean; maxTextBytes?: number },
): string {
  if (!attachments || attachments.length === 0) return "";
  const maxTextBytes = opts?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  let remainingTextBytes = maxTextBytes;

  const lines: string[] = [
    "<attached_files>",
    "The caller attached the following local images/files. Inspect them using your file/image reading tools as needed:",
  ];
  for (const att of attachments) {
    lines.push(`- [${att.kind} | ${att.mimeType} | ${formatSize(att.sizeBytes)}] ${att.path}`);
  }

  if (opts?.inlineTextFiles) {
    for (const att of attachments) {
      if (att.kind !== "file" || !isLikelyTextMime(att.mimeType) || remainingTextBytes <= 0) {
        continue;
      }
      const bounded = readBoundedBytes(att.path, remainingTextBytes);
      if (!bounded) continue;
      // Skip files containing NUL bytes (binary content).
      if (bounded.data.includes(0)) continue;
      remainingTextBytes -= bounded.data.length;
      const text = bounded.data.toString("utf8");
      const truncatedNote = bounded.truncated ? "\n... (truncated)" : "";
      lines.push("", `<attached_file path="${att.path}">`, `${text}${truncatedNote}`, "</attached_file>");
    }
  }

  lines.push("</attached_files>");
  return lines.join("\n");
}

export function appendAttachmentsToPrompt(
  prompt: string,
  attachments: ResolvedAttachment[] | undefined,
  opts?: { inlineTextFiles?: boolean; maxTextBytes?: number },
): string {
  const block = formatAttachmentsPromptBlock(attachments, opts);
  if (!block) return prompt;
  return `${prompt}\n\n${block}`;
}

export function readImageBase64(
  attachment: ResolvedAttachment,
  maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
): string | null {
  if (attachment.kind !== "image") return null;
  let fd: number | null = null;
  try {
    fd = openSync(attachment.path, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("base64");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}
