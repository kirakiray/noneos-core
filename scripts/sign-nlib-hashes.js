// 用根证书 active 密钥逐包签发 nlib 文件清单 -> nlib/<pkg>/nos-pkg.json
import fs from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { loadRootSigner, repoRoot } from "./lib/load-root-signer.js";
import { verifyData } from "../nos/crypto/crypto-verify.js";

const require = createRequire(import.meta.url);
const hashesByPackage = require(join(repoRoot, "nlib-hashes.json"));

const { sign, pair } = await loadRootSigner();

const sortHashes = (hashes) =>
  [...hashes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

const sameHashes = (left, right) => {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  const a = sortHashes(left);
  const b = sortHashes(right);
  return a.every(
    (item, index) =>
      item.path === b[index].path
      && item.hash === b[index].hash
      && item.size === b[index].size,
  );
};

let totalFiles = 0;
let signedPackages = 0;
let reusedPackages = 0;

for (const [pkg, hashes] of Object.entries(hashesByPackage)) {
  const manifestPath = join(repoRoot, "nlib", pkg, "nos-pkg.json");

  let previousVersion = 0;
  let existing = null;
  if (fs.existsSync(manifestPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      previousVersion = Number(existing.version) || 0;
    } catch {
      existing = null;
      previousVersion = 0;
    }
  }

  // 文件清单未变化、签名仍由当前 active 密钥签发且验签通过时，沿用原清单，
  // 不改 version/signTime。密钥轮换后 publicKey 不匹配会自动重签。
  const canReuse = Boolean(
    existing
    && existing.publicKey === pair.public
    && Number.isFinite(existing.version)
    && sameHashes(existing.hashes, hashes)
    && await verifyData(existing),
  );

  if (canReuse) {
    totalFiles += hashes.length;
    reusedPackages += 1;
    console.log(
      `未变化，沿用 nlib/${pkg}/nos-pkg.json：version=${existing.version}，${hashes.length} 个文件`,
    );
    continue;
  }

  const data = {
    version: Math.max(Date.now(), previousVersion + 1),
    publicKey: pair.public,
    signTime: Date.now(),
    hashes,
  };

  const signature = await sign(JSON.stringify(data));
  const finalData = {
    ...data,
    signature: btoa(String.fromCharCode(...new Uint8Array(signature))),
  };

  if (!(await verifyData(finalData))) {
    throw new Error(`${pkg}/nos-pkg.json 自校验失败`);
  }

  fs.writeFileSync(manifestPath, JSON.stringify(finalData, null, 2));
  totalFiles += hashes.length;
  signedPackages += 1;
  console.log(
    `已签发 nlib/${pkg}/nos-pkg.json：version=${finalData.version}，${hashes.length} 个文件`,
  );
}

console.log(
  `完成 nlib 清单签发：${Object.keys(hashesByPackage).length} 个包、${totalFiles} 个文件（新签发 ${signedPackages} 个，沿用 ${reusedPackages} 个）`,
);
