// src/shared/attachment-types.ts
// -------------------------------------------------------------------
// SINGLE SOURCE OF TRUTH for supported binary attachment types.
//
// To support a NEW file type:
//   1. Add one entry to ATTACHMENT_TYPES below (extensions + mimeType + kind).
//   2. ONLY if the new type needs a different multimodal payload SHAPE than the
//      existing ones, add a value to AttachmentKind and a matching branch in
//      buildAttachmentContentPart().
// Nothing else in the codebase needs to change: extension detection, MIME
// lookup, the reference tag and the payload builder all derive from here.
// -------------------------------------------------------------------

/**
 * Payload-shaping kind. Each kind maps to one native OpenAI-compatible content
 * part shape (see buildAttachmentContentPart). Add a new kind only when a new
 * payload shape is required (e.g. 'audio'); several extensions can share a kind.
 */
export type AttachmentKind = 'image' | 'pdf';

/** One supported attachment type: which extensions it covers and how it is sent. */
export interface AttachmentTypeDef {
  /** Lower-case file extensions (no leading dot) that map to this type. */
  extensions: string[];
  /** Media / MIME type, used both in the reference tag and the Data URI. */
  mimeType: string;
  /** Payload-shaping kind. */
  kind: AttachmentKind;
}

/**
 * The registry of supported binary attachment types. Extend this array to add
 * support for more file types. Extensions must be unique across all entries.
 */
export const ATTACHMENT_TYPES: AttachmentTypeDef[] = [
  { extensions: ['png'], mimeType: 'image/png', kind: 'image' },
  { extensions: ['jpg', 'jpeg'], mimeType: 'image/jpeg', kind: 'image' },
  { extensions: ['pdf'], mimeType: 'application/pdf', kind: 'pdf' },
  { extensions: ['ico'], mimeType: 'image/x-icon', kind: 'image' },
  // Future examples (uncomment / extend as needed):
  // { extensions: ['webp'], mimeType: 'image/webp', kind: 'image' },
  // { extensions: ['gif'],  mimeType: 'image/gif',  kind: 'image' },
];

/** Derived lookup: lower-case extension -> its AttachmentTypeDef. */
export const ATTACHMENT_EXTENSION_MAP: Record<string, AttachmentTypeDef> = (() => {
  const map: Record<string, AttachmentTypeDef> = {};
  for (const def of ATTACHMENT_TYPES) {
    for (const ext of def.extensions) {
      map[ext.toLowerCase()] = def;
    }
  }
  return map;
})();

/** All supported extensions (lower-case, no dots), derived from the registry. */
export const SUPPORTED_ATTACHMENT_EXTENSIONS: string[] = Object.keys(ATTACHMENT_EXTENSION_MAP);

/**
 * Build ONE native OpenAI-compatible multimodal content part for an attachment.
 * Returns null when the Data URI is missing or the kind has no known shape.
 * This is the ONLY place that knows how each kind is wired onto the request:
 *   - image -> { type: 'image_url', image_url: { url } }
 *   - pdf   -> { type: 'file', file: { filename, file_data } }
 */
export function buildAttachmentContentPart(
  kind: AttachmentKind,
  dataUri: string | undefined,
  fileName: string
): Record<string, unknown> | null {
  if (!dataUri) return null;
  switch (kind) {
    case 'image':
      return { type: 'image_url', image_url: { url: dataUri } };
    case 'pdf':
      return { type: 'file', file: { filename: fileName, file_data: dataUri } };
    default:
      return null;
  }
}
