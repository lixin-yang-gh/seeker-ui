// src/shared/fileUpdater.ts
// Shared utility: applies parsed block-replacement items to the file system.

import { resolveProjectPath, checkFileExists } from './utils';

/**
 * Check if a block replacement item has valid, actionable fields.
 * Only items inside fenced JSON code blocks (not free text) should be considered.
 */
export function isValidBlockItem(item: unknown): item is BlockReplacementItem {
  if (!item || typeof item !== 'object') return false;
  const i = item as Record<string, unknown>;
  return (
    typeof i.path === 'string' &&
    typeof i.op === 'string' &&
    ['add', 'replace', 'delete'].includes(i.op as string)
  );
}

export interface BlockReplacementItem {
  path: string;
  op: string;
  is_full_file: boolean;
  original: string | null;
  replacement: string | null;
  reason?: string;
  /** Sequential 1-based Update Item number (mirrors the parsed block order). */
  itemNumber?: number;
}

export interface FileUpdateResult {
  path: string;
  success: boolean;
  error?: string;
  operation?: string;
  /** Sequential 1-based Update Item number echoed back for display. */
  itemNumber?: number;
}

/**
 * Normalize all line-ending variants (CRLF, lone CR, LF) to a single \n.
 * This guarantees consistent line splitting/joining regardless of whether the
 * source file or the LLM-provided block uses Windows, classic-Mac, or Unix
 * newline conventions.
 */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function createFlexiblePattern(original: string): RegExp {
  // Normalize ALL line-ending variants to \n before building the pattern.
  const lines = normalizeNewlines(original).split('\n');
  const patternParts = lines.map(line => {
    // Trim leading/trailing whitespace and collapse internal whitespace
    const cleanedLine = line.trim().replace(/\s+/g, ' ');
    if (cleanedLine === '') {
      // For empty lines, allow any amount of horizontal whitespace (or empty)
      return '[ \\t]*';
    }
    // Escape regex special characters
    const escaped = cleanedLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Tolerate multiple spaces/tabs between words by replacing literal space with [ \\t]+
    const spaceTolerant = escaped.replace(/ /g, '[ \\t]+');
    // Allow leading and trailing horizontal whitespace on the line
    return `[ \\t]*${spaceTolerant}[ \\t]*`;
  });
  // Join with \r?\n to tolerate different line endings
  const pattern = patternParts.join('\\r?\\n');
  // Do not use 'g' flag so String.match returns a match object with index
  return new RegExp(pattern, 's');
}

/**
 * Aggressively trim a single line for line-by-line comparison.
 * Removes leading/trailing whitespace (spaces, tabs) and collapses any internal
 * runs of whitespace to a single space so that indentation differences and
 * stray trailing whitespace/control characters do not defeat the match.
 */
function canonicalizeLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/**
 * Last-resort fallback: locate the block by comparing trimmed lines.
 *
 * The LLM-provided `original` block is split into its non-empty canonicalized
 * lines. We then scan the file's canonicalized lines for a contiguous window
 * whose non-empty lines match the block's non-empty lines in order. This
 * tolerates leading tabs/whitespace, trailing whitespace, blank-line
 * differences, and stray special/whitespace characters that survive the
 * regex-based flexible matcher.
 *
 * Returns { start, end } as character offsets into the ORIGINAL (un-normalized)
 * content spanning the matched block (from the first matched line's start to
 * the last matched line's end), or null if no match is found.
 */
function findBlockByTrimmedLines(
  content: string,
  original: string
): { start: number; end: number } | null {
  const normalizedContent = normalizeNewlines(content);

  // Build an index of each content line's char offsets in normalizedContent.
  const contentLines: { text: string; start: number; end: number }[] = [];
  {
    let offset = 0;
    const rawLines = normalizedContent.split('\n');
    for (let i = 0; i < rawLines.length; i++) {
      const text = rawLines[i];
      const start = offset;
      const end = offset + text.length;
      contentLines.push({ text, start, end });
      // +1 for the '\n' separator (except conceptually after the last line)
      offset = end + 1;
    }
  }

  // Canonicalized, non-empty target lines (with their original index preserved).
  const targetLines = normalizeNewlines(original)
    .split('\n')
    .map(canonicalizeLine)
    .filter(l => l.length > 0);

  if (targetLines.length === 0) return null;

  // Pre-canonicalize content lines, remembering which are non-empty.
  const canonContent = contentLines.map(cl => ({
    canon: canonicalizeLine(cl.text),
    start: cl.start,
    end: cl.end,
  }));

  /**
   * Inner helper: attempt a forward scan starting at content index `startI`
   * against the given (already canonicalized) target line array.
   * Returns { start, end } offsets (in normalized space) on success, or null.
   */
  const tryScan = (
    startI: number,
    targets: string[]
  ): { start: number; end: number } | null => {
    let ti = 0;
    let ci = startI;
    let firstMatchStart = -1;
    let lastMatchEnd = -1;

    while (ci < canonContent.length && ti < targets.length) {
      const cLine = canonContent[ci];
      if (cLine.canon.length === 0) {
        ci++;
        continue;
      }
      if (cLine.canon === targets[ti]) {
        if (firstMatchStart === -1) firstMatchStart = cLine.start;
        lastMatchEnd = cLine.end;
        ti++;
        ci++;
      } else {
        break;
      }
    }

    if (ti === targets.length && firstMatchStart !== -1) {
      return { start: firstMatchStart, end: lastMatchEnd };
    }
    return null;
  };

  // Scan for a window of content lines whose non-empty canonical lines match
  // the target sequence in order.
  for (let i = 0; i < canonContent.length; i++) {
    // Only start a candidate window at a line matching the first target line.
    if (canonContent[i].canon !== targetLines[0]) continue;

    const result = tryScan(i, targetLines);
    if (result) {
      const start = mapNormalizedOffsetToOriginal(content, result.start);
      const end = mapNormalizedOffsetToOriginal(content, result.end);
      return { start, end };
    }
  }

  // Second pass: the LLM-provided anchor may have different indentation than
  // the actual file (e.g. 12-space vs 16-space leading whitespace). Retry
  // with a version of targetLines whose words are stripped of leading indent
  // — canonicalizeLine already collapses all whitespace, so the canonical
  // forms are identical regardless of indent depth. This means if the first
  // pass failed, the indentation difference was NOT the cause; the mismatch
  // must be in the non-whitespace content itself. We therefore attempt one
  // more pass where we apply a weaker prefix-suffix trim: compare only the
  // last N–1 and first N–1 lines (dropping the outermost lines which are
  // most likely to be anchor-context lines that differ between the LLM
  // response and the file). This is deliberately conservative to avoid false
  // positives on short blocks.
  if (targetLines.length >= 4) {
    const innerTargets = targetLines.slice(1, -1);
    for (let i = 0; i < canonContent.length; i++) {
      if (canonContent[i].canon !== innerTargets[0]) continue;
      const result = tryScan(i, innerTargets);
      if (result) {
        const start = mapNormalizedOffsetToOriginal(content, result.start);
        const end = mapNormalizedOffsetToOriginal(content, result.end);
        return { start, end };
      }
    }
  }

  return null;
}

/**
 * Map a character offset computed against the newline-normalized content back to
 * the corresponding offset in the original (un-normalized) content. Since
 * normalization only strips '\r' characters, we walk the original content and
 * advance a normalized-position counter, skipping '\r' bytes, until the target
 * normalized offset is reached.
 */
function mapNormalizedOffsetToOriginal(original: string, normalizedOffset: number): number {
  let normPos = 0;
  let i = 0;
  for (; i < original.length; i++) {
    if (normPos === normalizedOffset) break;
    const ch = original[i];
    if (ch === '\r') {
      // A lone '\r' or the '\r' in '\r\n' collapses to a single '\n' (or is
      // removed for lone CR). It does not advance the normalized counter here
      // because '\r\n' -> '\n' and lone '\r' -> '\n'; we count the '\n' side.
      const next = original[i + 1];
      if (next === '\n') {
        // '\r\n' pair: skip the '\r', the '\n' will advance normPos next loop.
        continue;
      } else {
        // lone '\r' became '\n' in normalized form -> advance normPos.
        normPos++;
        continue;
      }
    }
    normPos++;
  }
  return i;
}
/**
 * ─── Additive relaxed fallback matcher ─────────────────────────────
 * Everything below is NEW and is only consulted AFTER the exact,
 * flexible-regex and trimmed-line strategies in findAndReplaceInContent have
 * all failed. It never changes the behaviour of the existing matchers.
 *
 * Why the existing matchers can still miss a block: the LLM-provided "original"
 * anchor frequently differs from the on-disk text in ways that are invisible or
 * easy to overlook — smart/curly quotes vs straight quotes, en/em dashes vs a
 * hyphen, non-breaking or other unicode spaces, zero-width characters and BOMs,
 * CRLF vs LF, and added/dropped trailing punctuation. The exact and regex passes
 * compare these literally, and canonicalizeLine only collapses ASCII whitespace,
 * so any of the above defeats the match.
 *
 * Strategy: apply progressively more aggressive, lossy normalizations to BOTH
 * the file and the anchor and, at each level, accept a location ONLY when the
 * normalized block matches EXACTLY ONCE (uniqueness guard, to avoid a wrong
 * replacement). The loop is circuit-broken by the fixed number of levels and
 * stops as soon as a unique match is found, or as soon as a level is ambiguous.
 */

// Normalize common "lookalike" substitutions: smart quotes, dashes, unicode
// spaces, and zero-width/BOM characters. Newlines are normalized to '\n' too.
function normalizeLookalikes(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/[   -   　]/g, ' ')
    .replace(/[​‌‍﻿]/g, '');
}

type LineRelaxer = (line: string) => string;

// Relaxation levels, least to most aggressive. Each canonicalizes a single line;
// an empty result is treated as a blank line and skipped during scanning.
const RELAX_LEVELS: LineRelaxer[] = [
  (l) => normalizeLookalikes(l).replace(/\s+/g, ' ').trim(),
  (l) => normalizeLookalikes(l).replace(/\s+/g, '').trim(),
  (l) => normalizeLookalikes(l).replace(/\s+/g, '').trim().toLowerCase(),
  (l) => normalizeLookalikes(l).replace(/[\s'";,]+/g, '').trim().toLowerCase(),
  (l) => normalizeLookalikes(l).toLowerCase().replace(/[^a-z0-9]+/g, ''),
];

/**
 * Locate a block with one line-relaxer. Returns char offsets into the ORIGINAL
 * (un-normalized) content, but ONLY when the relaxed non-empty target sequence
 * occurs exactly once. Otherwise returns 'none' or 'multiple'.
 */
function findUniqueRelaxed(
  content: string,
  original: string,
  relax: LineRelaxer
): { start: number; end: number } | 'none' | 'multiple' {
  const normalizedContent = normalizeNewlines(content);
  const contentLines: { start: number; end: number; relaxed: string }[] = [];
  {
    let offset = 0;
    const raw = normalizedContent.split('\n');
    for (let i = 0; i < raw.length; i++) {
      const text = raw[i];
      const start = offset;
      const end = offset + text.length;
      contentLines.push({ start, end, relaxed: relax(text) });
      offset = end + 1;
    }
  }

  const targets = normalizeNewlines(original)
    .split('\n')
    .map(relax)
    .filter((l) => l.length > 0);
  if (targets.length === 0) return 'none';

  let found: { start: number; end: number } | null = null;
  for (let i = 0; i < contentLines.length; i++) {
    if (contentLines[i].relaxed !== targets[0]) continue;

    let ti = 0;
    let ci = i;
    let firstStart = -1;
    let lastEnd = -1;
    while (ci < contentLines.length && ti < targets.length) {
      const c = contentLines[ci];
      if (c.relaxed.length === 0) {
        ci++;
        continue;
      }
      if (c.relaxed === targets[ti]) {
        if (firstStart === -1) firstStart = c.start;
        lastEnd = c.end;
        ti++;
        ci++;
      } else {
        break;
      }
    }

    if (ti === targets.length && firstStart !== -1) {
      if (found) return 'multiple';
      found = {
        start: mapNormalizedOffsetToOriginal(content, firstStart),
        end: mapNormalizedOffsetToOriginal(content, lastEnd),
      };
    }
  }

  return found ?? 'none';
}

/**
 * Loop the relaxation levels (circuit-broken by RELAX_LEVELS.length) and return
 * the first level at which the block is located UNIQUELY. Returns null if no
 * level yields a single unambiguous match. Stops early at the first ambiguous
 * level, since looser levels can only be more ambiguous.
 */
function findBlockRelaxedUnique(content: string, original: string): { start: number; end: number } | null {
  const MAX_LEVELS = RELAX_LEVELS.length; // circuit breaker
  for (let level = 0; level < MAX_LEVELS; level++) {
    const res = findUniqueRelaxed(content, original, RELAX_LEVELS[level]);
    if (res === 'multiple') break;
    if (res !== 'none') return res;
  }
  return null;
}


/**
 * Attempt to find and replace (or add) a block in the content.
 * Matching strategy (in order):
 *   1. Exact substring match.
 *   2. Flexible indentation/whitespace regex match.
 *   3. Trimmed line-by-line match (tolerates leading tabs/whitespace, trailing
 *      whitespace/special characters, and blank-line differences).
 * Returns the updated content if found, or null if not found.
 */
function findAndReplaceInContent(
  content: string,
  original: string,
  replacement: string,
  op: 'replace' | 'add'
): string | null {
  // 1) Attempt exact match
  const exactIndex = content.indexOf(original);
  if (exactIndex !== -1) {
    if (op === 'add') {
      return content.slice(0, exactIndex + original.length) + '\n' + replacement + content.slice(exactIndex + original.length);
    } else {
      return content.slice(0, exactIndex) + replacement + content.slice(exactIndex + original.length);
    }
  }

  // 2) Fallback: flexible indentation matching
  const pattern = createFlexiblePattern(original);
  const match = content.match(pattern);
  if (match) {
    const foundBlock = match[0];
    const index = match.index!;
    if (op === 'add') {
      return content.slice(0, index + foundBlock.length) + '\n' + replacement + content.slice(index + foundBlock.length);
    } else {
      return content.slice(0, index) + replacement + content.slice(index + foundBlock.length);
    }
  }

  // 3) Last-resort fallback: trimmed line-by-line matching. This handles cases
  // where leading tabs/whitespace, trailing whitespace, or stray special
  // characters in the LLM-provided original block prevent the regex matcher
  // from locating the block.
  const trimmedMatch = findBlockByTrimmedLines(content, original);
  if (trimmedMatch) {
    const { start, end } = trimmedMatch;
    if (op === 'add') {
      return content.slice(0, end) + '\n' + replacement + content.slice(end);
    } else {
      return content.slice(0, start) + replacement + content.slice(end);
    }
  }

  // 4) Additive relaxed fallback: only reached when 1-3 all failed. Loops over
  // progressively relaxed, uniqueness-guarded matching (circuit-broken) and acts
  // only on a single unambiguous hit. Leaves the strategies above untouched.
  const relaxedMatch = findBlockRelaxedUnique(content, original);
  if (relaxedMatch) {
    const { start, end } = relaxedMatch;
    if (op === 'add') {
      return content.slice(0, end) + '\n' + replacement + content.slice(end);
    } else {
      return content.slice(0, start) + replacement + content.slice(end);
    }
  }

  return null;
}


/**
 * Ensure that the directory structure for a file path exists, and that the
 * target file itself exists (creating an empty file if necessary). This
 * allows block-replacement items targeting new files or files inside
 * not-yet-created subfolders to succeed without manual pre-creation.
 *
 * @param absPath     Absolute file path to check/create.
 * @param createFile  When true, also create an empty file if it does not exist.
 */
export async function ensureFileAndDirectory(
  absPath: string,
  createFile: boolean
): Promise<void> {
  // Extract the directory portion of the path. Handle both Windows and POSIX
  // separators so the utility works cross-platform.
  const lastSep = Math.max(absPath.lastIndexOf('/'), absPath.lastIndexOf('\\'));
  const dirPath = lastSep > 0 ? absPath.slice(0, lastSep) : '';

  if (dirPath) {
    const dirExists = await checkFileExists(dirPath);
    if (!dirExists) {
      await window.electronAPI.mkdir(dirPath);
    }
  }

  if (createFile) {
    const fileExists = await checkFileExists(absPath);
    if (!fileExists) {
      await window.electronAPI.writeFile(absPath, '');
    }
  }
}

/**
 * Apply a single block replacement item to the file system.
 */
async function applyItem(
  item: BlockReplacementItem,
  rootFolder: string
): Promise<FileUpdateResult> {
  const absPath = resolveProjectPath(item.path, rootFolder);
  const op = item.op.toLowerCase();

  try {
    if (op === 'delete' && item.is_full_file) {
      // No delete API exposed; write empty string as a no-op guard —
      // callers should confirm before invoking.
      // If a true delete IPC is added later, call it here.
      return { path: absPath, success: false, error: 'Full-file delete not supported via this utility.', operation: item.op };
    }

    if (op === 'add' && item.is_full_file) {
      // Create new file with replacement content.
      // Ensure the parent directory structure exists before writing.
      await ensureFileAndDirectory(absPath, false);
      await window.electronAPI.writeFile(absPath, item.replacement ?? '');
      return { path: absPath, success: true, operation: item.op };
    }

    if (op === 'replace' && item.is_full_file) {
      // Ensure the parent directory structure exists before writing.
      await ensureFileAndDirectory(absPath, false);
      await window.electronAPI.writeFile(absPath, item.replacement ?? '');
      return { path: absPath, success: true, operation: item.op };
    }

    // Partial ops: read → mutate → write.
    // Ensure both the directory structure and the target file exist before
    // reading. If the file does not exist yet, create an empty one so that
    // the read/mutate/write cycle can proceed.
    await ensureFileAndDirectory(absPath, true);
    const fileData = await window.electronAPI.readFile(absPath);
    let content = fileData.content;

    if (op === 'delete' && item.original != null) {
      const newContent = findAndReplaceInContent(content, item.original, '', 'replace');
      if (newContent === null) {
        return { path: absPath, success: false, error: 'Original block not found in file (exact or flexible).', operation: item.op };
      }
      await window.electronAPI.writeFile(absPath, newContent);
      return { path: absPath, success: true, operation: item.op };
    }

    if ((op === 'replace' || op === 'add') && item.original != null) {
      const newContent = findAndReplaceInContent(content, item.original, item.replacement ?? '', op);
      if (newContent === null) {
        return { path: absPath, success: false, error: 'Original block not found in file (exact or flexible).', operation: item.op };
      }
      await window.electronAPI.writeFile(absPath, newContent);
      return { path: absPath, success: true, operation: item.op };
    }

    return { path: absPath, success: false, error: `Unhandled op/is_full_file combination: ${item.op}/${item.is_full_file}`, operation: item.op };
  } catch (err: any) {
    return { path: absPath, success: false, error: err?.message ?? String(err), operation: item.op };
  }
}

/**
 * Apply all block replacement items sequentially.
 * Returns per-item results.
 */
export async function applyBlockReplacements(
  items: BlockReplacementItem[],
  rootFolder: string
): Promise<FileUpdateResult[]> {
  const results: FileUpdateResult[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // Attach the sequential 1-based Update Item number to each result so the UI
    // can render it on the left of every file update result item. Prefer the
    // number assigned at parse time; fall back to the loop position.
    const itemNumber = item.itemNumber ?? i + 1;
    const result = await applyItem(item, rootFolder);
    results.push({ ...result, itemNumber });
  }
  return results;
}
