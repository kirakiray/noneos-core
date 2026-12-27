// 校验 nos-lib 各包的 nos-pkg.json：签名有效性、签名者是否 active、文件清单是否与磁盘一致
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve, relative, join } from "node:path";

import { verifyData } from "../nos/crypto/crypto-verify.js";
import { shouldIncludeInPack } from "./lib/pack-filter.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const nosLibDir = join(repoRoot, "nos-lib");
const MANIFEST_NAME = "nos-pkg.json";

const rootCert = require(join(repoRoot, "nos/root-cert.json"));
const activeKeys = rootCert.keys
  .filter((key) => key.status === "active")
  .map((key) => key.publicKey);

const packages = fs
  .readdirSync(nosLibDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  .map((entry) => entry.name)
  .sort();

const errors = [];
let totalFiles = 0;

for (const pkg of packages) {
  const pkgDir = join(nosLibDir, pkg);
  const manifestPath = join(pkgDir, MANIFEST_NAME);

  if (!fs.existsSync(manifestPath)) {
    errors.push(`${pkg}: missing ${MANIFEST_NAME}`);
    continue;
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    errors.push(`${pkg}: invalid manifest JSON (${err.message})`);
    continue;
  }

  if (!activeKeys.includes(manifest.publicKey)) {
    errors.push(`${pkg}: manifest is not signed by an active root key`);
  }
  if (!(await verifyData(manifest))) {
    errors.push(`${pkg}: manifest signature verification failed`);
  }
  if (!Number.isFinite(Number(manifest.version))) {
    errors.push(`${pkg}: manifest version is not a number`);
  }
  if (!Array.isArray(manifest.hashes)) {
    errors.push(`${pkg}: manifest hashes is not an array`);
    continue;
  }

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".DS_Store") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name !== MANIFEST_NAME) {
        const relPath = relative(pkgDir, full).split(path.sep).join("/");
        if (shouldIncludeInPack(relPath)) files.push(full);
      }
    }
  };
  walk(pkgDir);

  const listed = new Map(manifest.hashes.map((item) => [item.path, item]));
  for (const file of files) {
    const relPath = relative(pkgDir, file).split(path.sep).join("/");
    const item = listed.get(relPath);
    if (!item) {
      errors.push(`${pkg}: file not in manifest: ${relPath}`);
      continue;
    }
    const data = fs.readFileSync(file);
    const hash = crypto.createHash("sha256").update(data).digest("hex");
    if (hash !== item.hash || data.length !== item.size) {
      errors.push(`${pkg}: hash/size mismatch: ${relPath}`);
    }
    listed.delete(relPath);
  }
  for (const leftover of listed.keys()) {
    errors.push(`${pkg}: manifest entry has no file: ${leftover}`);
  }

  totalFiles += files.length;
  console.log(
    `verify-noslib ok：${pkg}/nos-pkg.json version=${manifest.version}，${files.length} 个文件`,
  );
}

if (fs.existsSync(join(nosLibDir, "nos-lib.json"))) {
  errors.push("legacy global manifest nos-lib/nos-lib.json should be removed");
}

if (errors.length > 0) {
  console.error("nos-lib manifest verification failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(
  `verify-noslib ok：${packages.length} 个包、${totalFiles} 个文件，共 ${packages.length} 份签名清单`,
);
