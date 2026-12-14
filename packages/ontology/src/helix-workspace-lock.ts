import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

const host = Buffer.from(hostname()).toString("base64url");

export async function acquireWorkspaceHelixWriteLock(projectionRoot: string): Promise<() => Promise<void>> {
  const lock = join(projectionRoot, ".helix-rebuild.lock");
  const token = randomUUID();
  const owner = `owner.${host}.${process.pid}.${token}`;
  const candidate = `${lock}.${token}`;
  const release = async () => {
    await rename(lock, candidate);
    await rm(candidate, { recursive: true });
  };

  for (;;) {
    const owners = await readdir(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (owners === undefined) {
      await mkdir(candidate, { mode: 0o700 });
      let published = false;
      try {
        await writeFile(join(candidate, owner), "", { mode: 0o600, flag: "wx" });
        await rename(candidate, lock);
        published = true;
        return release;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
      } finally {
        if (!published) await rm(candidate, { recursive: true, force: true });
      }
    } else {
      const oldOwner = owners[0];
      if (owners.length !== 1 || oldOwner === undefined || !isDeadLocalOwner(oldOwner)) {
        throw Object.assign(new Error("Another Helix projection write holds this workspace lock."), { code: "EEXIST" });
      }
      try {
        await rename(join(lock, oldOwner), join(lock, owner));
        return release;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

function isDeadLocalOwner(owner: string): boolean {
  const match = /^owner\.([\w-]+)\.([1-9]\d*)\.[\da-f-]{36}$/.exec(owner);
  if (match?.[1] !== host) return false;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
