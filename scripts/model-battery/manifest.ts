import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface HeldOutManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface HeldOutManifest {
  readonly algorithm: "sha256";
  readonly canonicalization: "utf8-file-bytes-concatenated-in-filename-order";
  readonly files: readonly HeldOutManifestFile[];
  readonly bundleSha256: string;
}

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

export async function readHeldOutManifest(directory: string): Promise<HeldOutManifest> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort((left, right) => left.localeCompare(right));
  const files: HeldOutManifestFile[] = [];
  const chunks: Buffer[] = [];
  for (const name of names) {
    const bytes = await readFile(join(directory, name));
    files.push({ path: `held-out/${name}`, bytes: bytes.byteLength, sha256: hash(bytes) });
    chunks.push(bytes);
  }
  return {
    algorithm: "sha256",
    canonicalization: "utf8-file-bytes-concatenated-in-filename-order",
    files,
    bundleSha256: hash(Buffer.concat(chunks))
  };
}

export function serializeHeldOutManifest(manifest: HeldOutManifest): string {
  return JSON.stringify(manifest, null, 2) + "\n";
}
