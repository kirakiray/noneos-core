/**
 * nos-lib 分包签名清单校验。
 *
 * - 每个顶层包目录（如 nos-lib/locale-text/）各有自己的清单
 *   nos-lib/<pkg>/nos-pkg.json，由 scripts/calculate-noslib-hashes.js +
 *   scripts/sign-noslib-hashes.js 构建期生成并签发（整文件 SHA-256）。
 * - 运行时只加载当前请求所属包的清单：先用内置 pin 校验签名者，再验签名；
 *   清单 version 按包单调递增（防回滚），升级版本时只清空该包的 OPFS 缓存。
 * - 缓存命中不重复校验（写入前已校验）；缓存未命中才校验并落盘。
 * - localhost / 127.0.0.1 / [::1] 视为开发环境，跳过整套校验（与 dev 直连一致）。
 */
import { verifyData } from "../../../nos/crypto/crypto-verify.js";
import { getFileHandle, getRootDirectory } from "./file-system.js";

const MANIFEST_BASE_URL = "https://core.noneos.com/nos-lib";
const MANIFEST_NAME = "nos-pkg.json";
const CACHE_DIR = "nos-lib";
const MANIFEST_CACHE_DIR = "nos-lib/.manifests";

// 构建期由 rollup.config.js 注入（根证书中未退役的密钥公钥）
const PINNED_PUBLIC_KEYS = new Set(__NOSLIB_PINNED_KEYS__);

const manifestPromises = new Map();
const manifestLoadedAt = new Map();

// 与文件 SWR 相同的 TTL：定期重新拉取清单，避免 SW 常驻时长期看不到 nos-lib 更新
const MANIFEST_TTL = 5 * 60 * 1000;

export const isLocalhostHost = (host = location.host) =>
  /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

const sha256Hex = async (blob) => {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

const isTrustedManifest = async (manifest) => {
  if (!manifest || typeof manifest !== "object") return false;
  if (!PINNED_PUBLIC_KEYS.has(manifest.publicKey)) return false;
  if (!Array.isArray(manifest.hashes)) return false;
  try {
    return await verifyData(manifest);
  } catch {
    return false;
  }
};

const manifestCachePath = (pkg) => `${MANIFEST_CACHE_DIR}/${pkg}.json`;

// 解析 /nos-lib/<pkg>/<relPath>，非法路径返回 null
const parsePackagePath = (path) => {
  const match = /^\/nos-lib\/([^/]+)\/(.+)$/.exec(path);
  if (!match) return null;
  const pkg = match[1];
  if (!pkg || pkg === "." || pkg === "..") return null;
  return { pkg, relPath: match[2] };
};

const readCachedManifest = async (pkg) => {
  const handle = await getFileHandle({ path: manifestCachePath(pkg) }).catch(
    () => null,
  );
  if (!handle) return null;
  const file = await handle.getFile();
  if (!file.size) return null;
  try {
    return JSON.parse(await file.text());
  } catch {
    return null;
  }
};

const writeCachedManifest = async (pkg, manifest) => {
  const handle = await getFileHandle({
    path: manifestCachePath(pkg),
    create: true,
  });
  const writable = await handle.createWritable();
  await writable.write(new Blob([JSON.stringify(manifest)]));
  await writable.close();
};

// 只清理当前包的缓存目录，避免一个包升级时清空所有已缓存包
const purgePackageCache = async (pkg) => {
  try {
    const root = await getRootDirectory();
    const nosLibDir = await root.getDirectoryHandle(CACHE_DIR).catch(() => null);
    if (!nosLibDir) return;
    await nosLibDir.removeEntry(pkg, { recursive: true });
  } catch (err) {
    if (err?.name !== "NotFoundError") throw err;
  }
};

const fetchOnlineManifest = async (pkg) => {
  try {
    const response = await fetch(
      `${MANIFEST_BASE_URL}/${encodeURIComponent(pkg)}/${MANIFEST_NAME}`,
      { cache: "no-store" },
    );
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return await response.json();
  } catch (err) {
    console.warn(`[nos-lib] fetch manifest failed (${pkg}):`, err);
    return null;
  }
};

const loadManifest = async (pkg) => {
  const cached = await readCachedManifest(pkg);
  const trustedCached = (await isTrustedManifest(cached)) ? cached : null;
  const online = await fetchOnlineManifest(pkg);

  if (online && (await isTrustedManifest(online))) {
    const onlineVersion = Number(online.version) || 0;
    const cachedVersion = Number(trustedCached?.version) || 0;

    if (onlineVersion < cachedVersion) {
      // 旧签名清单重放：拒绝降级，继续使用已缓存的较新清单
      console.warn(
        `[nos-lib] manifest rollback rejected (${pkg}): online=${onlineVersion} cached=${cachedVersion}`,
      );
      return trustedCached;
    }

    if (onlineVersion > cachedVersion) {
      // 新清单意味着该包文件可能已更新，清空该包旧缓存避免命中未校验的旧文件
      await purgePackageCache(pkg);
      await writeCachedManifest(pkg, online);
    }

    return online;
  }

  return trustedCached;
};

export const getVerifiedManifest = (pkg) => {
  const loadedAt = manifestLoadedAt.get(pkg) || 0;
  const expired = loadedAt && Date.now() - loadedAt >= MANIFEST_TTL;
  if (!manifestPromises.has(pkg) || expired) {
    manifestLoadedAt.set(pkg, Date.now());
    const promise = loadManifest(pkg);
    manifestPromises.set(pkg, promise);
    promise.catch(() => {
      if (manifestPromises.get(pkg) === promise) {
        manifestPromises.delete(pkg);
        manifestLoadedAt.delete(pkg);
      }
    });
  }
  return manifestPromises.get(pkg);
};

/**
 * 校验 nos-lib 文件（只加载该文件所属包的清单）
 * @param {string} path 归一化后的虚拟路径，如 /nos-lib/locale-text/...
 * @param {Blob} blob 文件内容
 * @returns {Promise<boolean>}
 */
export const verifyNosLibFile = async (path, blob) => {
  if (isLocalhostHost()) return true;

  const parsed = parsePackagePath(path);
  if (!parsed) return false;
  const { pkg, relPath } = parsed;

  const manifest = await getVerifiedManifest(pkg);
  if (!manifest) return false;

  const entry = manifest.hashes.find((item) => item.path === relPath);
  if (!entry || entry.size !== blob.size) return false;

  return (await sha256Hex(blob)) === entry.hash;
};
