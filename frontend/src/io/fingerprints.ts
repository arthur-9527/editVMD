import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export function contentDigest(data: Uint8Array | ArrayBuffer) {
  return bytesToHex(sha256(data instanceof Uint8Array ? data : new Uint8Array(data)));
}

export async function fileDigest(file: Blob) {
  const hash = sha256.create();
  const chunk = 2 * 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += chunk) {
    hash.update(new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer()));
  }
  return bytesToHex(hash.digest());
}

/** 与 backend/app/upload_identity.py 一致：只去掉公共的第一层目录。 */
export async function modelFingerprint(pmx: string, files: { path: string; file: File }[]) {
  const prefix = pmx.split("/")[0] + "/";
  const skip = files.every(({ path }) => path.startsWith(prefix)) ? prefix.length : 0;
  const key = (path: string) => bytesToHex(utf8ToBytes(path.slice(skip)));
  const lines: string[] = [];
  let pmx_sha256 = "";
  for (const { path, file } of files) {
    const digest = await fileDigest(file);
    if (path === pmx) pmx_sha256 = digest;
    lines.push(`${key(path)}:${digest}`);
  }
  return { pmx_sha256, sha256: contentDigest(utf8ToBytes([key(pmx), ...lines.sort()].join("\n"))) };
}
