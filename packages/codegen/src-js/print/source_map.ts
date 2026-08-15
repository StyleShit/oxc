// Source map generation.
//
// Mapped writes record output offsets and original positions while printing. This module converts
// them to generated positions and encodes a standard Source Map v3 in one pass at the end.

import { debugAssert } from "../asserts.ts";
import { getLineStarts, positionAtOffset } from "./source_position.ts";

import type { Options, SourceMap } from "./options.ts";
import type { State } from "../state.ts";

/** Convert deferred mapping data into a standard Source Map v3 object. */
export function generateSourceMap(state: State, options: Options): SourceMap {
  debugAssert(
    state.mapOffsets !== null &&
      state.mapPositions !== null &&
      state.mapNames !== null &&
      state.mapSourceOffsets !== null,
    "Source map arrays should exist when sourcemap generation is enabled",
  );

  const { output, mapOffsets, mapPositions, mapNames, mapSourceOffsets } = state;
  const { sourceText } = options;
  const sourceLineStarts =
    sourceText === undefined ? undefined : (state.sourceLineStarts ?? getLineStarts(sourceText));
  const encodedLines: string[][] = [[]];
  const names: string[] = [];
  const nameIds = new Map<string, number>();

  let outputLine = 0;
  let lineStart = 0;
  let nextLineStart = findNextLineStart(output, 0);
  let previousGeneratedColumn = 0;
  let previousOriginalLine = 0;
  let previousOriginalColumn = 0;
  let previousNameId = 0;

  for (let index = 0; index < mapOffsets.length; index++) {
    const offset = mapOffsets[index];
    while (offset >= nextLineStart) {
      outputLine++;
      lineStart = nextLineStart;
      nextLineStart = findNextLineStart(output, lineStart);
      previousGeneratedColumn = 0;
      encodedLines.push([]);
    }

    const generatedColumn = offset - lineStart;
    const sourceOffset = mapSourceOffsets[index];
    const original =
      sourceText !== undefined && sourceLineStarts !== undefined && sourceOffset !== undefined
        ? positionAtOffset(sourceText, sourceLineStarts, sourceOffset)
        : mapPositions[index];
    debugAssert(original !== undefined, "A mapping should have an offset or loc position");
    if (original === undefined) continue;
    const originalLine = original.line - 1;

    // All mappings point into the one source file, so the source-index delta is always zero (`A`).
    let segment =
      encodeVlq(generatedColumn - previousGeneratedColumn) +
      "A" +
      encodeVlq(originalLine - previousOriginalLine) +
      encodeVlq(original.column - previousOriginalColumn);

    const name = mapNames[index];
    if (name !== undefined) {
      let nameId = nameIds.get(name);
      if (nameId === undefined) {
        nameId = names.length;
        names.push(name);
        nameIds.set(name, nameId);
      }
      segment += encodeVlq(nameId - previousNameId);
      previousNameId = nameId;
    }

    encodedLines[outputLine].push(segment);
    previousGeneratedColumn = generatedColumn;
    previousOriginalLine = originalLine;
    previousOriginalColumn = original.column;
  }

  const map: SourceMap = {
    version: 3,
    mappings: encodedLines.map((line) => line.join(",")).join(";"),
    names,
    sources: [options.sourceFileName ?? ""],
  };
  if (sourceText !== undefined) map.sourcesContent = [sourceText];
  return map;
}

/** Encode one signed source-map delta as base64 VLQ. */
function encodeVlq(value: number): string {
  let vlq = value < 0 ? -value * 2 + 1 : value * 2;
  let encoded = "";
  do {
    let digit = vlq % 32;
    vlq = Math.floor(vlq / 32);
    if (vlq > 0) digit += 32;
    encoded += BASE64_CHARS[digit];
  } while (vlq > 0);
  return encoded;
}

/** Find the UTF-16 offset after the next ECMAScript line terminator. */
function findNextLineStart(output: string, from: number): number {
  // Let the regexp engine scan long generated lines. A JS `charCodeAt` loop is much slower for
  // large literals, while `lastIndex` avoids allocating a substring just to start the search at
  // `from`.
  NEXT_LINE_TERMINATOR_REGEX.lastIndex = from;
  const match = NEXT_LINE_TERMINATOR_REGEX.exec(output);
  return match === null ? Infinity : match.index + match[0].length;
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// `\r\n` must be one line terminator, rather than two.
const NEXT_LINE_TERMINATOR_REGEX = /\r\n|[\r\n\u2028\u2029]/g;
