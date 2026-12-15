export interface FileCounts {
  folders: number;
  core: number;
  config: number;
  other: number;
}

// Only nonempty content directories can be inferred from the synced paths.
export function countFiles(paths: Iterable<string>, configDir = ".obsidian"): FileCounts {
  const folders = new Set<string>();
  const prefix = configDir.toLowerCase() + "/";
  let core = 0, config = 0, other = 0;
  for (const raw of paths) {
    const path = raw.replaceAll("\\", "/").replace(/^\/+/, "");
    if (path.toLowerCase().startsWith(prefix)) {
      config++;
      continue;
    }
    if (/\.(md|canvas|base)$/i.test(path)) core++;
    else other++;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const parent = path.slice(0, i);
      if (folders.has(parent)) break;
      folders.add(parent);
    }
  }
  return { folders: folders.size, core, config, other };
}
