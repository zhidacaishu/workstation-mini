const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { loadConfig } = require('../src/config');

const STALE_INDEX_DAYS = 90;
const SQLITE_COMPANIONS = ['-wal', '-shm', '-journal'];
const INDEX_SUFFIXES = ['', ...SQLITE_COMPANIONS, '-corrupt'];

/**
 * 索引库放在应用数据目录里，每个资料库一份，文件名取资料库路径的散列。
 *
 * 以前放在资料库根目录（workstation.db）。资料库常放在云盘里，SQLite 的 WAL 文件被
 * 云盘同步搅乱就会损坏；两台电脑共用同一个云盘资料库时还会互相覆盖对方的索引。
 * 索引本来就是可以随时重建的派生数据，没有理由跟着资料库走。
 */
function indexDatabasePath(indexDir, vaultDir) {
  const normalized = path.resolve(vaultDir);
  let canonical = normalized;
  try {
    // 解析物理规范路径，避免 macOS 上 /var 与 /private/var、APFS 大小写或 NFC/NFD 别名
    // 为同一个资料库生成多份重复索引；同时保留大小写敏感卷上两个不同目录的区分。
    canonical = fs.realpathSync.native ? fs.realpathSync.native(normalized) : fs.realpathSync(normalized);
  } catch {
    canonical = normalized;
  }
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const hash = crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
  return path.join(indexDir, `${hash}.db`);
}

/** SQLite 的近期写入可能只反映在日志文件中。无法确定活动时间时保留整组文件。 */
function latestIndexMtimeMs(basePath) {
  try {
    const db = fs.lstatSync(basePath);
    if (!db.isFile()) return null;
    let latest = db.mtimeMs;
    for (const suffix of SQLITE_COMPANIONS) {
      const companion = fs.lstatSync(basePath + suffix, { throwIfNoEntry: false });
      if (!companion) continue;
      if (!companion.isFile()) return null;
      latest = Math.max(latest, companion.mtimeMs);
    }
    return latest;
  } catch {
    return null;
  }
}

/** 切换过的资料库会留下索引；很久没用的删掉，需要时会重建。 */
function pruneStaleIndexes(indexDir, keepPath, now = Date.now()) {
  let entries;
  try { entries = fs.readdirSync(indexDir); } catch { return; }
  const keep = path.basename(keepPath);
  for (const name of entries) {
    if (!/^[a-f0-9]{16}\.db$/.test(name) || name === keep) continue;
    const file = path.join(indexDir, name);
    const latest = latestIndexMtimeMs(file);
    if (latest === null || now - latest < STALE_INDEX_DAYS * 86_400_000) continue;
    try {
      for (const suffix of INDEX_SUFFIXES) fs.rmSync(file + suffix, { force: true });
    } catch {}
  }
}

const LEGACY_INDEX_IDLE_DAYS = 3;

/**
 * 旧版本把索引放在资料库根目录的 workstation.db。新版本不再用它，留着只是占地方，
 * 资料库在云盘里时还会被反复同步。几天没动过才删：另一台设备如果还在跑旧版本、
 * 正开着这个文件，它会一直更新修改时间，这里就不碰。删掉也没有损失 —— 索引随时能重建。
 */
function removeLegacyVaultIndex(vaultDir, now = Date.now()) {
  const legacy = path.join(vaultDir, 'workstation.db');
  const removed = [];
  const latest = latestIndexMtimeMs(legacy);
  if (latest === null || now - latest < LEGACY_INDEX_IDLE_DAYS * 86_400_000) return removed;
  for (const suffix of INDEX_SUFFIXES) {
    try {
      fs.rmSync(legacy + suffix);
      removed.push(path.basename(legacy + suffix));
    } catch {}
  }
  return removed;
}

function createRuntimeConfig(settings, { isProduction = true, windowChrome = 'native', indexDir = '' } = {}) {
  if (!settings.vaultDir) throw new Error('尚未选择资料库目录。');
  return loadConfig({
    ...settings,
    ...(indexDir ? { dbPath: indexDatabasePath(indexDir, settings.vaultDir) } : {}),
    isProduction,
    windowChrome,
    internalToken: crypto.randomBytes(32).toString('hex')
  });
}

function clearIndexDatabase(dbPath) {
  if (!dbPath) return;
  for (const suffix of INDEX_SUFFIXES) {
    try { fs.rmSync(dbPath + suffix, { force: true }); } catch {}
  }
}

module.exports = {
  createRuntimeConfig,
  indexDatabasePath,
  clearIndexDatabase,
  pruneStaleIndexes,
  removeLegacyVaultIndex,
  STALE_INDEX_DAYS,
  LEGACY_INDEX_IDLE_DAYS,
  INDEX_SUFFIXES
};
