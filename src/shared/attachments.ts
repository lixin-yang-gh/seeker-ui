// src/shared/attachments.ts
// -------------------------------------------------------------------
// Shared helpers for binary file attachments (images + PDFs) that are
// embedded into inference requests as Base64 Data URIs using the native
// OpenAI-compatible multimodal message format.
//
// Used by:
//   - FileTree.tsx            -> allow supported binary types to be selected.
//   - PromptOrganizerTab.tsx  -> build verbal references + Base64 payload.
//   - open-router.ts / venice.ts / custom-openai.ts -> build the multimodal
//                               user message content array.
// -------------------------------------------------------------------

import {
  ATTACHMENT_EXTENSION_MAP,
  buildAttachmentContentPart,
  type AttachmentKind,
} from './attachment-types';

// Re-export the shared type + registry-derived constant so existing imports
// from './attachments' keep working unchanged.
export type { AttachmentKind } from './attachment-types';
export { SUPPORTED_ATTACHMENT_EXTENSIONS } from './attachment-types';

/** A binary attachment travelling alongside the text prompt. */
export interface InferenceAttachment {
  /** Absolute path on disk. */
  path: string;
  /** Project-root-relative path, e.g. "<project_root>/docs/spec.pdf". */
  relPath: string;
  /** High-level kind used to pick the native payload shape. */
  kind: AttachmentKind;
  /** MIME type, e.g. "image/png" or "application/pdf". */
  mimeType: string;
  /** Bare file name, e.g. "spec.pdf". */
  fileName: string;
  /** Base64-encoded file bytes WITHOUT any "data:" prefix. */
  base64?: string;
  /** Full Data URI: "data:<mime>;base64,<...>". Built right before the call. */
  dataUri?: string;
}

/** Lower-cased file extension (without the dot), or '' when there is none. */
export function getAttachmentExtension(filePath: string): string {
  const name = filePath.split(/[\\/]/).pop() || filePath;
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** True when the path is a supported binary attachment (image or PDF). */
export function isSupportedAttachmentPath(filePath: string): boolean {
  return getAttachmentExtension(filePath) in ATTACHMENT_EXTENSION_MAP;
}

/** The attachment kind for a path, or null when unsupported. */
export function getAttachmentKind(filePath: string): AttachmentKind | null {
  const def = ATTACHMENT_EXTENSION_MAP[getAttachmentExtension(filePath)];
  return def ? def.kind : null;
}

/** The MIME type for a path, or null when unsupported. */
export function getAttachmentMimeType(filePath: string): string | null {
  const def = ATTACHMENT_EXTENSION_MAP[getAttachmentExtension(filePath)];
  return def ? def.mimeType : null;
}

/** Compose a Base64 Data URI from a MIME type and raw Base64 payload. */
export function buildDataUri(mimeType: string, base64: string): string {
  return `data:${mimeType};base64,${base64}`;
}

/**
 * Build the reference entry that stands in for a binary attachment inside the
 * <referenced_files> section. It carries NO bytes and reuses the SAME <file>
 * tag as text files, so binaries line up with the rest of the list. The file
 * type is conveyed by the media_type / kind attributes, and embedded_as marks
 * that the bytes travel separately as a multimodal attachment (a Base64 Data
 * URI in the message content). No positional index is emitted: the model maps
 * a path mention to the matching attachment by media_type/kind (PDF parts also
 * carry the file name), which removes any index-vs-payload mismatch risk.
 */
export function buildAttachmentReferenceBlock(args: {
  relPath: string;
  kind: AttachmentKind;
  mimeType: string;
}): string {
  const { relPath, kind, mimeType } = args;
  return `<file path="${relPath}" media_type="${mimeType}" kind="${kind}" embedded_as="multimodal_attachment"></file>`;
}

/**
 * Build the `content` field of the user message. When there are no attachments
 * the plain prompt string is returned unchanged (preserving the original wire
 * format). Otherwise an OpenAI-compatible multimodal array is returned:
 *   - images -> { type: 'image_url', image_url: { url: <dataUri> } }
 *   - PDFs   -> { type: 'file', file: { filename, file_data: <dataUri> } }
 * These are the most widely supported, most native shapes across OpenRouter,
 * Venice and generic OpenAI-compatible endpoints.
 */
export function buildMultimodalUserContent(
  userPrompt: string,
  attachments?: InferenceAttachment[]
): string | Array<Record<string, unknown>> {
  const usable = (attachments || []).filter((a) => a && a.dataUri);
  if (usable.length === 0) return userPrompt;

  const parts: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }];
  for (const att of usable) {
    const part = buildAttachmentContentPart(att.kind, att.dataUri, att.fileName);
    if (part) parts.push(part);
  }
  return parts;
}
