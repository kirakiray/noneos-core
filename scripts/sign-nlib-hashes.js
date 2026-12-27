// 用根证书 active 密钥逐包签发 nlib 文件清单 -> nlib/<pkg>/nos-pkg.json
import fs from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { loadRootSigner, repoRoot } from "./lib/load-root-signer.js";
import { verifyData } from "../nos/crypto/crypto-verify.js";

const require = createRequire(import.meta.url);
const hashesByPackage = require(join(repoRoot, "nlib-hashes.json"));

const { sign, pair } = await loadRootSigner();

let totalFiles = 0;

for (const [pkg, hashes] of Object.entries(hashesByPackage)) {
  const manifestPath = join(repoRoot, "nlib", pkg, "nos-pkg.json");

  let previousVersion = 0;
  if (fs.existsSync(manifestPath)) {
    try {
      previousVersion =
        Number(JSON.parse(fs.readFileSync(manifestPath, "utf8")).version) || 0;
    } catch {
      previousVersion = 0;
    }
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
  console.log(
    `已签发 nlib/${pkg}/nos-pkg.json：version=${finalData.version}，${hashes.length} 个文件`,
  );
}

console.log(
  `完成 nlib 清单签发：${Object.keys(hashesByPackage).length} 个包、${totalFiles} 个文件`,
);
