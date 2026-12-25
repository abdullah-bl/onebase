// Keeping some of the disk free. SQLite needs room for its write-ahead log even to delete, so on a
// disk that is completely full nothing can be deleted to make space again. The server therefore
// stops adding data while there is still a reserve: reads, deletes and updates that fit in the
// space the file already has keep working.

import { statfsSync } from "node:fs";
import { OnebaseError } from "./database";

/** Kept free on the disk with the data, unless ONEBASE_DISK_RESERVE_MB says otherwise (0: nothing is). */
const DISK_RESERVE_BYTES = 64 * 2 ** 20;
/** On a small disk, no more than this share of it. */
const DISK_RESERVE_SHARE = 0.1;

/** A write or upload refused because the disk (or the database file) can't grow. */
export class StorageFullError extends OnebaseError {
  constructor(message: string) {
    super(message, "The server is out of storage space, so it can't save new data right now.");
    this.name = "StorageFullError";
  }
}

export type DiskRoom = {
  /** Bytes free on the disk. */
  free: number;
  /** Bytes that may still be used before only the reserve is left; 0 or less when there are none. */
  room: number;
};

/** How much room there is on the disk holding `path`, or null when the system doesn't say. */
export function diskRoom(path: string): DiskRoom | null {
  let free: number;
  let total: number;
  try {
    const fs = statfsSync(path);
    free = fs.bavail * fs.bsize;
    total = fs.blocks * fs.bsize;
  } catch {
    return null;
  }
  if (!(total > 0)) return null; // some network filesystems report nothing
  const setting = process.env.ONEBASE_DISK_RESERVE_MB;
  const reserve = setting && Number(setting) >= 0 ? Number(setting) * 2 ** 20 : Math.min(DISK_RESERVE_BYTES, total * DISK_RESERVE_SHARE);
  return { free, room: reserve > 0 ? free - reserve : Infinity };
}

const megabytes = (bytes: number) => `${Math.floor(bytes / 2 ** 20).toLocaleString("en-US")} MB`;

export function describeFullDisk(path: string): string {
  const disk = diskRoom(path);
  return (
    `The disk with ${path} is nearly full${disk ? ` (${megabytes(disk.free)} free)` : ""}, so nothing new can be stored. ` +
    `Reads and deletes still work: delete documents, or give the server a bigger disk. $ONEBASE_DISK_RESERVE_MB sets how much is kept free.`
  );
}
