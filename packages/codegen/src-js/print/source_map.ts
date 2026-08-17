// Source map generation.
//
// Mapped writes record output offsets and original positions while printing. This module converts
// them to generated positions and encodes a standard Source Map v3 in one pass at the end.

import { debugAssert } from "../asserts.ts";

import type { Options, SourceMap } from "./options.ts";
import type { State } from "../state.ts";

/** Convert deferred mapping data into a standard Source Map v3 object. */
export function generateSourceMap(state: State, options: Options): SourceMap {
  debugAssert(
    state.mapPositions !== null,
    "Source map positions should exist when sourcemap generation is enabled",
  );

  const { output, mapPositions, mapNames } = state;
  const mappingCount = mapPositions.length >> 1;
  const { sourceText } = options;
  debugAssert(
    sourceText !== undefined || mappingCount === 0,
    "Mappings should only be recorded when sourceText is available",
  );
  if (sourceText === undefined || mappingCount === 0) {
    const map: SourceMap = {
      version: 3,
      mappings: "",
      names: [],
      sources: [options.sourceFileName ?? ""],
    };
    if (sourceText !== undefined) map.sourcesContent = [sourceText];
    return map;
  }

  const mappingParts: string[] = [];
  const names: string[] = [];
  let nameIds: Map<string, number> | undefined;
  let mapNameEntryIndex = 0;
  let nextNamedMappingIndex = (mapNames?.[0] as number | undefined) ?? Infinity;

  let sourceLineStarts: number[] | undefined;
  let sourceScanOffset = 0;
  let sourceLine = 0;
  let sourceLineStart = 0;
  let replayedSourceScanTotal = 0;
  let lineStart = 0;
  // Proving an output contains only `\n` takes a full scan. Amortize it only when enough mappings
  // will benefit; sparse maps and huge one-line literals stay on the single-pass regexp path.
  const useOutputLineFeedFastPath =
    mappingCount >= MIN_LF_FAST_PATH_MAPPINGS &&
    output.length <= mappingCount * MAX_LF_FAST_PATH_CHARS_PER_MAPPING &&
    !hasUncommonLineTerminator(output);
  const useSourceLineFeedFastPath =
    mappingCount >= MIN_LF_FAST_PATH_MAPPINGS &&
    sourceText.length <= mappingCount * MAX_LF_FAST_PATH_CHARS_PER_MAPPING &&
    !hasUncommonLineTerminator(sourceText);
  let nextLineStart = findNextLineStart(output, 0, useOutputLineFeedFastPath);
  let hasSegmentOnLine = false;
  let previousGeneratedColumn = 0;
  let previousOriginalLine = 0;
  let previousOriginalColumn = 0;
  let previousNameId = 0;

  for (let index = 0, positionIndex = 0; index < mappingCount; index++, positionIndex += 2) {
    const offset = mapPositions[positionIndex];
    while (offset >= nextLineStart) {
      lineStart = nextLineStart;
      nextLineStart = findNextLineStart(output, lineStart, useOutputLineFeedFastPath);
      previousGeneratedColumn = 0;
      hasSegmentOnLine = false;
      mappingParts.push(";");
    }

    const generatedColumn = offset - lineStart;
    let sourceOffset = mapPositions[positionIndex + 1];
    // Rust end mappings use `span.end - 1`, which may land inside a multi-byte code point. The JS
    // equivalent can land on a low surrogate; normalize it back to the code point's start.
    if (sourceOffset > 0) {
      const char = sourceText.charCodeAt(sourceOffset);
      if (
        char >= 0xdc00 &&
        char <= 0xdfff &&
        sourceText.charCodeAt(sourceOffset - 1) >= 0xd800 &&
        sourceText.charCodeAt(sourceOffset - 1) <= 0xdbff
      ) {
        sourceOffset--;
      }
    }
    let originalLine: number;
    let originalColumn: number;
    if (sourceLineStarts === undefined) {
      if (sourceOffset >= sourceScanOffset) {
        // Mappings almost always advance through the source. Scan only the text between this
        // mapping and the last one instead of building a line table for the whole source.
        if (useSourceLineFeedFastPath) {
          while (sourceScanOffset < sourceOffset) {
            const lineBreak = sourceText.indexOf("\n", sourceScanOffset);
            if (lineBreak === -1 || lineBreak >= sourceOffset) {
              sourceScanOffset = sourceOffset;
              break;
            }
            sourceScanOffset = lineBreak + 1;
            sourceLine++;
            sourceLineStart = sourceScanOffset;
          }
        } else {
          while (sourceScanOffset < sourceOffset) {
            const char = sourceText.charCodeAt(sourceScanOffset);
            if (char === 13 && sourceText.charCodeAt(sourceScanOffset + 1) === 10) {
              // An offset on the `\n` of `\r\n` still belongs to the preceding line.
              if (sourceScanOffset + 1 === sourceOffset) break;
              sourceScanOffset += 2;
              sourceLine++;
              sourceLineStart = sourceScanOffset;
            } else if (char === 10 || char === 13 || char === 0x2028 || char === 0x2029) {
              sourceScanOffset++;
              sourceLine++;
              sourceLineStart = sourceScanOffset;
            } else {
              sourceScanOffset++;
            }
          }
        }
      } else if (
        sourceOffset >= sourceLineStart ||
        (sourceScanOffset - sourceOffset <= MAX_BACKWARD_SOURCE_SCAN &&
          replayedSourceScanTotal + sourceScanOffset - sourceOffset <=
            Math.max(MAX_REPLAYED_SOURCE_SCAN, sourceText.length))
      ) {
        // Parent/end mappings and locally reordered nodes can step backwards. These moves are
        // normally within the current line or a nearby one, so a short reverse scan is cheaper
        // than allocating a complete line table.
        // A same-line backtrack needs no scan and leaves the forward cursor where it is. When the
        // mapping crosses a line, count the text a later forward step must replay; once replaying
        // costs as much as building a line table, the fallback below becomes cheaper.
        if (sourceOffset < sourceLineStart) {
          replayedSourceScanTotal += sourceScanOffset - sourceOffset;
          while (sourceOffset < sourceLineStart) {
            let index = sourceLineStart - 1;
            if (sourceText.charCodeAt(index) === 10 && sourceText.charCodeAt(index - 1) === 13) {
              index -= 2;
            } else {
              index--;
            }
            while (index >= 0) {
              const char = sourceText.charCodeAt(index);
              if (char === 10 || char === 13 || char === 0x2028 || char === 0x2029) break;
              index--;
            }
            sourceLineStart = index + 1;
            sourceLine--;
          }
          sourceScanOffset = sourceOffset;
        }
      } else {
        // A heavily transformed AST can jump arbitrarily far backwards or oscillate repeatedly.
        // Build the table lazily once reverse scanning crosses either limit.
        sourceLineStarts = getLineStarts(sourceText);
        sourceLine = findSourceLine(sourceLineStarts, sourceOffset, previousOriginalLine);
        sourceLineStart = sourceLineStarts[sourceLine];
        sourceScanOffset = sourceOffset;
      }

      originalLine = sourceLine;
      originalColumn = sourceOffset - sourceLineStart;
    } else {
      originalLine = findSourceLine(sourceLineStarts, sourceOffset, previousOriginalLine);
      originalColumn = sourceOffset - sourceLineStarts[originalLine];
    }

    // All mappings point into the one source file, so the source-index delta is always zero (`A`).
    let segment =
      encodeVlq(generatedColumn - previousGeneratedColumn) +
      "A" +
      encodeVlq(originalLine - previousOriginalLine) +
      encodeVlq(originalColumn - previousOriginalColumn);

    if (index === nextNamedMappingIndex) {
      const name = mapNames![mapNameEntryIndex + 1] as string;
      nameIds ??= new Map<string, number>();
      let nameId = nameIds.get(name);
      if (nameId === undefined) {
        nameId = names.length;
        names.push(name);
        nameIds.set(name, nameId);
      }
      segment += encodeVlq(nameId - previousNameId);
      previousNameId = nameId;
      mapNameEntryIndex += 2;
      nextNamedMappingIndex = (mapNames![mapNameEntryIndex] as number | undefined) ?? Infinity;
    }

    if (hasSegmentOnLine) mappingParts.push(",");
    mappingParts.push(segment);
    hasSegmentOnLine = true;
    previousGeneratedColumn = generatedColumn;
    previousOriginalLine = originalLine;
    previousOriginalColumn = originalColumn;
  }

  const map: SourceMap = {
    version: 3,
    mappings: mappingParts.join(""),
    names,
    sources: [options.sourceFileName ?? ""],
  };
  if (sourceText !== undefined) map.sourcesContent = [sourceText];
  return map;
}

/** Build UTF-16 offsets to the start of every ECMAScript source line. */
function getLineStarts(sourceText: string): number[] {
  const lineStarts = [0];
  for (let index = 0; index < sourceText.length; index++) {
    const char = sourceText.charCodeAt(index);
    if (char !== 10 && char !== 13 && char !== 0x2028 && char !== 0x2029) continue;
    if (char === 13 && sourceText.charCodeAt(index + 1) === 10) index++;
    lineStarts.push(index + 1);
  }
  return lineStarts;
}

/** Find the source line containing `sourceOffset`, starting close to the previous result. */
function findSourceLine(lineStarts: number[], sourceOffset: number, previousLine: number): number {
  // Source mappings normally advance through the original file. Search the next few lines
  // linearly, as V8 optimizes this small predictable loop well, then fall back for large jumps or
  // transformed ASTs whose source locations move backwards.
  if (sourceOffset >= lineStarts[previousLine]) {
    const end = Math.min(previousLine + LINE_SEARCH_ITERATIONS + 1, lineStarts.length);
    for (let line = previousLine + 1; line < end; line++) {
      if (lineStarts[line] > sourceOffset) return line - 1;
    }
    if (end === lineStarts.length) return lineStarts.length - 1;
  } else {
    const end = Math.max(previousLine - LINE_SEARCH_ITERATIONS, 0);
    for (let line = previousLine - 1; line >= end; line--) {
      if (lineStarts[line] <= sourceOffset) return line;
    }
  }

  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lineStarts[middle] <= sourceOffset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Encode one signed source-map delta as base64 VLQ. */
function encodeVlq(value: number): string {
  if (value >= VLQ_CACHE_MIN && value <= VLQ_CACHE_MAX) {
    return VLQ_CACHE[value - VLQ_CACHE_MIN];
  }
  return encodeVlqSlow(value);
}

/** Encode an uncached signed source-map delta as base64 VLQ. */
function encodeVlqSlow(value: number): string {
  let vlq = value < 0 ? -value * 2 + 1 : value * 2;
  let encoded = "";
  if (vlq <= MAX_BITWISE_VLQ) {
    do {
      let digit = vlq & 31;
      vlq >>>= 5;
      if (vlq > 0) digit |= 32;
      encoded += BASE64_CHARS[digit];
    } while (vlq > 0);
    return encoded;
  }

  do {
    let digit = vlq % 32;
    vlq = Math.floor(vlq / 32);
    if (vlq > 0) digit += 32;
    encoded += BASE64_CHARS[digit];
  } while (vlq > 0);
  return encoded;
}

/** Find the UTF-16 offset after the next ECMAScript line terminator. */
function findNextLineStart(output: string, from: number, useLineFeedFastPath: boolean): number {
  if (useLineFeedFastPath) {
    const index = output.indexOf("\n", from);
    return index === -1 ? Infinity : index + 1;
  }

  // Let the regexp engine scan long generated lines. A JS `charCodeAt` loop is much slower for
  // large literals, while `lastIndex` avoids allocating a substring just to start the search at
  // `from`.
  NEXT_LINE_TERMINATOR_REGEX.lastIndex = from;
  const match = NEXT_LINE_TERMINATOR_REGEX.exec(output);
  return match === null ? Infinity : match.index + match[0].length;
}

/** Whether output contains a line terminator other than `\n`. */
function hasUncommonLineTerminator(output: string): boolean {
  // V8's specialized substring search is substantially faster than a regexp scan here, even when
  // all three searches miss. This also avoids allocating regexp match state for the common path.
  return (
    output.indexOf("\r") !== -1 ||
    output.indexOf("\u2028") !== -1 ||
    output.indexOf("\u2029") !== -1
  );
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const LINE_SEARCH_ITERATIONS = 16;
const MIN_LF_FAST_PATH_MAPPINGS = 64;
const MAX_LF_FAST_PATH_CHARS_PER_MAPPING = 256;
const MAX_BACKWARD_SOURCE_SCAN = 4096;
const MAX_REPLAYED_SOURCE_SCAN = 16384;
const MAX_BITWISE_VLQ = 0x7fffffff;
const VLQ_CACHE_MIN = -64;
const VLQ_CACHE_MAX = 63;
const VLQ_CACHE = /* @__PURE__ */ Array.from(
  { length: VLQ_CACHE_MAX - VLQ_CACHE_MIN + 1 },
  (_, index) => encodeVlqSlow(index + VLQ_CACHE_MIN),
);

// `\r\n` must be one line terminator, rather than two.
const NEXT_LINE_TERMINATOR_REGEX = /\r\n|[\r\n\u2028\u2029]/g;
