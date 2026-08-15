// Source-position conversion shared by mapping collection and final source-map encoding.

import type { Position } from "./options.ts";

/** Build UTF-16 offsets to the start of every ECMAScript source line. */
export function getLineStarts(sourceText: string): number[] {
  const lineStarts = [0];
  for (let index = 0; index < sourceText.length; index++) {
    const char = sourceText.charCodeAt(index);
    if (char !== 10 && char !== 13 && char !== 0x2028 && char !== 0x2029) continue;
    if (char === 13 && sourceText.charCodeAt(index + 1) === 10) index++;
    lineStarts.push(index + 1);
  }
  return lineStarts;
}

/** Convert a UTF-16 source offset to a one-based line and zero-based UTF-16 column. */
export function positionAtOffset(
  sourceText: string,
  lineStarts: number[],
  sourceOffset: number,
): Position {
  // Rust end mappings use `span.end - 1`, which may land inside a multi-byte code point. The JS
  // equivalent can land on a low surrogate; normalize it back to the code point's start.
  if (
    sourceOffset > 0 &&
    sourceText.charCodeAt(sourceOffset) >= 0xdc00 &&
    sourceText.charCodeAt(sourceOffset) <= 0xdfff &&
    sourceText.charCodeAt(sourceOffset - 1) >= 0xd800 &&
    sourceText.charCodeAt(sourceOffset - 1) <= 0xdbff
  ) {
    sourceOffset--;
  }

  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lineStarts[middle] <= sourceOffset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: sourceOffset - lineStarts[low] };
}

/** Convert an ESTree loc position to an absolute UTF-16 source offset. */
export function offsetAtPosition(
  sourceText: string,
  lineStarts: number[],
  position: Position,
): number | undefined {
  const lineIndex = position.line - 1;
  if (
    !Number.isSafeInteger(position.line) ||
    !Number.isSafeInteger(position.column) ||
    lineIndex < 0 ||
    lineIndex >= lineStarts.length ||
    position.column < 0
  ) {
    return undefined;
  }

  const lineStart = lineStarts[lineIndex];
  let lineEnd = lineStarts[lineIndex + 1] ?? sourceText.length;
  if (lineIndex + 1 < lineStarts.length) {
    lineEnd--;
    if (sourceText.charCodeAt(lineEnd - 1) === 13 && sourceText.charCodeAt(lineEnd) === 10) {
      lineEnd--;
    }
  }
  const offset = lineStart + position.column;
  return offset <= lineEnd ? offset : undefined;
}
