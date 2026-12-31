// How much of its memory limit the server is using. A process that goes over the limit of its
// container (or systemd's MemoryMax) is killed on the spot, dropping every connection, so the HTTP
// layer turns new connections away and lets go of clients that don't keep up before it comes to that.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Bytes in use, the limit they count against, and how many of them the system holds for sockets. */
export type MemoryUse = { used: number; limit: number; sockets?: number };

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};

/** The path of this process's group under cgroup v2, or null without one. */
const ownGroup = (self: string) => /^0::(\/.*)$/m.exec(read(self) ?? "")?.[1] ?? null;

/** The file with what this process's group has in memory (Linux cgroup v2), or null without one. */
export function memoryStatFile(root = "/sys/fs/cgroup", self = "/proc/self/cgroup"): string | null {
  const group = ownGroup(self);
  const path = group && join(root, group, "memory.stat");
  return path && read(path) !== null ? path : null;
}

/**
 * Reads this process's use against the nearest limit set on it (Linux cgroup v2: Docker,
 * Kubernetes, systemd). Null when there is no limit to read.
 */
export function memoryGauge(root = "/sys/fs/cgroup", self = "/proc/self/cgroup"): (() => MemoryUse | null) | null {
  const group = ownGroup(self);
  if (!group) return null;
  for (let path = group; ; path = dirname(path)) {
    const dir = join(root, path);
    // "max" where there is none.
    if (Number(read(join(dir, "memory.max"))) > 0) {
      return () => {
        // Read each time: a limit can be changed while the server runs.
        const limit = Number(read(join(dir, "memory.max")));
        const current = Number(read(join(dir, "memory.current")));
        const stat = read(join(dir, "memory.stat"));
        if (!(limit > 0) || !(current > 0) || !stat) return null;
        // Cached file pages count towards the limit too, but the kernel takes them back when it
        // needs to. A database bigger than the limit would otherwise look like a full server.
        const held = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
        return { used: Math.max(0, current - held("active_file") - held("inactive_file")), limit, sockets: held("sock") };
      };
    }
    if (path === "/") return null;
  }
}
