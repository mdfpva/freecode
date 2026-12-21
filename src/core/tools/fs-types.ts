export interface FsEntry {
  path: string;
  name: string;
  type: "file" | "dir";
  size: number;
  mtimeMs: number;
  symlink?: boolean;
}

export interface WorkspaceFs {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  stat(path: string): Promise<FsEntry | null>;
  readDir(path: string): Promise<FsEntry[]>;
}
