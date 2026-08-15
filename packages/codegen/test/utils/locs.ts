// Synthesizing `loc` on an AST.
//
// `oxc-parser` emits byte spans, not `loc`, so anything exercising the source-map paths with mappings
// actually recorded - the source-map tests, the source-map benchmarks - first walks the AST
// computing a `loc` for every node from its `start` / `end` offsets, as producers such as Acorn
// would have provided.

import type { Position } from "../../dist/index.js";

/**
 * Build a function converting a source offset to a line and column.
 *
 * @param source - Source text
 * @returns Function taking an offset and returning a 1-based line and 0-based column
 */
function lineColTable(source: string): (offset: number) => Position {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10 /* \n */) lineStarts.push(i + 1);
  }

  return (offset) => {
    let lo = 0,
      hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - lineStarts[lo] };
  };
}

/**
 * Add a `loc` to every node in the AST, computed from its `start` / `end` offsets.
 *
 * @param root - AST to walk, which is mutated
 * @param source - Source text the AST was parsed from
 */
export function addLocs(root: object, source: string): void {
  const posOf = lineColTable(source);
  const stack: unknown[] = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;

    if (Array.isArray(node)) {
      for (const child of node) {
        stack.push(child);
      }
      continue;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.type === "string" && typeof record.start === "number") {
      record.loc = { start: posOf(record.start), end: posOf(record.end as number) };
    }

    for (const key in record) {
      if (key === "loc" || key === "parent") continue;
      const child = record[key];
      if (child !== null && typeof child === "object") stack.push(child);
    }
  }
}
