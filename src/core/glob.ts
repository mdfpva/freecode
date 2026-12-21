/**
 * Dependency-free glob matcher shared by Node and browser faces.
 * Supports *, **, ?, [abc], [!abc], and {a,b} brace expansion.
 */

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  let depth = 0;
  let close = -1;
  const pieces: string[] = [];
  let lastSplit = open + 1;
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") {
      depth++;
      if (depth === 1) continue;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        pieces.push(pattern.slice(lastSplit, i));
        break;
      }
    } else if (ch === "," && depth === 1) {
      pieces.push(pattern.slice(lastSplit, i));
      lastSplit = i + 1;
    }
  }
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  if (pieces.length === 0) return [pattern];
  const results: string[] = [];
  for (const piece of pieces) {
    for (const expanded of expandBraces(prefix + piece + suffix)) {
      results.push(expanded);
    }
  }
  return results;
}

function segmentToRegExp(segment: string): RegExp {
  let source = "^";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "*") {
      source += "[^/]*";
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "[") {
      let end = i + 1;
      if (segment[end] === "!" || segment[end] === "^") end++;
      if (segment[end] === "]") end++;
      while (end < segment.length && segment[end] !== "]") end++;
      if (end >= segment.length) {
        source += "\\[";
      } else {
        let content = segment.slice(i + 1, end);
        if (content.startsWith("!")) content = `^${content.slice(1)}`;
        else if (content.startsWith("^")) content = `\\${content}`;
        source += `[${content.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  source += "$";
  return new RegExp(source);
}

function normalizeForMatch(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\/+/, "");
  normalized = normalized.replace(/\/+/g, "/");
  return normalized;
}

function matchSegments(patternSegments: string[], pathSegments: string[]): boolean {
  const memo = new Map<string, boolean>();
  const segmentRegexCache = new Map<string, RegExp>();

  function matchesSegment(patternSeg: string, pathSeg: string): boolean {
    if (pathSeg.startsWith(".") && !patternSeg.startsWith(".")) return false;
    let regex = segmentRegexCache.get(patternSeg);
    if (!regex) {
      regex = segmentToRegExp(patternSeg);
      segmentRegexCache.set(patternSeg, regex);
    }
    return regex.test(pathSeg);
  }

  function walk(pi: number, si: number): boolean {
    const key = `${pi}:${si}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    if (pi === patternSegments.length) {
      result = si === pathSegments.length;
    } else if (patternSegments[pi] === "**") {
      // Match zero or more segments; ** never consumes dot-prefixed segments by default.
      if (walk(pi + 1, si)) {
        result = true;
      } else if (si < pathSegments.length && !pathSegments[si]!.startsWith(".")) {
        result = walk(pi, si + 1);
      }
    } else if (si < pathSegments.length && matchesSegment(patternSegments[pi]!, pathSegments[si]!)) {
      result = walk(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  }

  return walk(0, 0);
}

export function globMatch(pattern: string, filePath: string): boolean {
  if (!pattern) return false;
  let pat = normalizeForMatch(pattern);
  if (pat === "") pat = "*";
  if (pat.endsWith("/")) pat += "**";
  const path = normalizeForMatch(filePath);
  const pathSegments = path === "" ? [] : path.split("/");
  for (const expanded of expandBraces(pat)) {
    const patternSegments = expanded.split("/").filter((segment) => segment !== "");
    if (matchSegments(patternSegments, pathSegments)) return true;
  }
  return false;
}
