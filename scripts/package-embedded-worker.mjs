#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");

const args = process.argv.slice(2);
let outDir = join(repoRoot, "dist", "embedded-worker");
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--out" || args[i] === "-o") && args[i + 1]) {
    outDir = resolve(args[i + 1]);
    i++;
  }
}

const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
const version = String(pkg.version ?? "").trim();
if (!version) {
  throw new Error("Could not read Sumi version from package.json.");
}

const workerPath = join(repoRoot, "dist", "worker", "index.js");
const rawBytes = await readFile(workerPath);
const sha256 = createHash("sha256").update(rawBytes).digest("hex");

// Apple's Compression framework `.zlib` (COMPRESSION_ZLIB) uses raw DEFLATE (RFC 1951).
const compressed = deflateRawSync(rawBytes, { level: 9 });

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "sumi-worker.js.zlib"), compressed);
await writeFile(
  join(outDir, "sumi-worker-meta.json"),
  `${JSON.stringify(
    {
      version,
      sha256,
      uncompressedBytes: rawBytes.byteLength,
      compressedBytes: compressed.byteLength,
    },
    null,
    2
  )}\n`,
  "utf8"
);

console.log(
  `Packaged Sumi ${version} baseline into ${outDir} (${(rawBytes.byteLength / 1024 / 1024).toFixed(2)} MiB -> ${(compressed.byteLength / 1024 / 1024).toFixed(2)} MiB raw-deflate, sha256 ${sha256.slice(0, 12)}...)`
);
