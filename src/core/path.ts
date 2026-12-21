/**
 * Logical workspace paths use POSIX separators and are always rooted at "/".
 * This keeps file tools identical on Linux, macOS, Windows, Android, and iOS.
 */

export function normalizeLogicalPath(input: string, base = "/"): string {
  if (typeof input !== "string") throw new Error("Path must be a string");
  let raw = input.trim();
  if (raw === "") raw = base;
  raw = raw.replace(/\\/g, "/");
  if (!raw.startsWith("/")) {
    raw = `${base === "/" ? "" : base.replace(/\/+$/, "")}/${raw}`;
  }
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) {
        throw new Error(`Path escapes the workspace root: ${input}`);
      }
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}

export function displayLogicalPath(logicalPath: string): string {
  if (logicalPath === "/" || logicalPath === "") return ".";
  return logicalPath.replace(/^\/+/, "");
}

export function logicalBasename(logicalPath: string): string {
  if (logicalPath === "/") return "";
  const index = logicalPath.lastIndexOf("/");
  return index === -1 ? logicalPath : logicalPath.slice(index + 1);
}

export function logicalDirname(logicalPath: string): string {
  if (logicalPath === "/" || logicalPath === "") return "/";
  const index = logicalPath.lastIndexOf("/");
  if (index <= 0) return "/";
  return logicalPath.slice(0, index);
}

export function logicalJoin(base: string, child: string): string {
  return normalizeLogicalPath(child, base);
}
