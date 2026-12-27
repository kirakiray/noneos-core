// 计算 nlib/ 的逐文件 SHA-256（整文件哈希，与 SW 端 crypto.subtle.digest 一致）
// 按顶层包目录分组产出临时 nlib-hashes.json，随后由 sign-nlib-hashes.js
// 逐包签名生成 nlib/<pkg>/nos-pkg.json
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve, relative, join } from "node:path";
import { shouldIncludeInPack } from "./lib/pack-filter.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const nlibDir = resolve(__dirname, "../nlib");
const outputPath = resolve(__dirname, "../nlib-hashes.json");
const MANIFEST_NAME = "nos-pkg.json";

const packages = fs
  .readdirSync(nlibDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  .map((entry) => entry.name)
  .sort();

const hashesByPackage = {};

for (const pkg of packages) {
  const pkgDir = join(nlibDir, pkg);
  const files = [];

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".DS_Store") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name !== MANIFEST_NAME) {
        files.push(full);
      }
    }
  };
  walk(pkgDir);

  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const hashes = files
    .map((file) => relative(pkgDir, file).split(path.sep).join("/"))
    .filter(shouldIncludeInPack)
    .map((relPath) => {
      const file = join(pkgDir, relPath);
      const data = fs.readFileSync(file);
      return {
        path: relPath,
        hash: crypto.createHash("sha256").update(data).digest("hex"),
        size: data.length,
      };
    });

  if (hashes.length > 0) {
    hashesByPackage[pkg] = hashes;
  }
}

fs.writeFileSync(outputPath, JSON.stringify(hashesByPackage, null, 2));
const totalFiles = Object.values(hashesByPackage).reduce(
  (sum, hashes) => sum + hashes.length,
  0,
);
console.log(
  `已计算 nlib 哈希：${Object.keys(hashesByPackage).length} 个包、${totalFiles} 个文件 -> nlib-hashes.json`,
);
