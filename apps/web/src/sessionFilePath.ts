export function sessionFilePath(path: string, root: string | undefined, home: string | null) {
  if (!root || !home || path.split("/").includes("..")) return undefined;
  if (path === home || path.startsWith(home + "/")) return path;
  return path === root || path.startsWith(root + "/") ? home + path.slice(root.length) : undefined;
}
