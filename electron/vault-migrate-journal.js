const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { replaceFile } = require('../src/vault/atomic');

/**
 * 「复制并切换」的进度日志，存在应用数据目录里，不在资料库里。
 *
 * 复制先写进目标目录下的隐藏暂存目录 .workstation-migrate-<uuid>，再逐项移进目标目录。
 * 进程在这期间被杀（关机、崩溃、强制退出）时，迁移自己的清理逻辑没有机会运行：暂存目录会一直留着，
 * 目标目录从此算「非空」，再也没法复制迁移。下次启动凭这份日志收拾：
 * - copying：还没有东西移进目标目录，删掉暂存目录，目标目录就恢复原样；
 * - publishing：移到一半，目标目录里可能只有部分文件，删掉暂存目录并提醒用户不要直接使用；
 * - published：副本已经完整，但切换没有完成，提醒用户副本还在；
 * - discarding：切换失败后正在撤销副本，删到一半，同样提醒用户不要直接使用。
 *
 * 每次迁移一条记录。上一次的残留暂时收拾不掉（目标盘没接上、文件被占用）时记录留着，
 * 新的迁移另起一条，不会把旧记录覆盖掉。暂存目录名里的随机 UUID 只记在这里，按名字认领不会误删别人的目录。
 */
const JOURNAL_VERSION = 1;
const PHASES = new Set(['copying', 'publishing', 'published', 'discarding']);
const MIGRATION_STAGING_PATTERN = /^\.workstation-migrate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeRecord(value) {
  if (!value || !PHASES.has(value.phase)) return null;
  if (typeof value.sourceDir !== 'string' || !path.isAbsolute(value.sourceDir)) return null;
  if (typeof value.targetDir !== 'string' || !path.isAbsolute(value.targetDir)) return null;
  if (typeof value.stagingName !== 'string' || !MIGRATION_STAGING_PATTERN.test(value.stagingName)) return null;
  return {
    phase: value.phase,
    sourceDir: path.resolve(value.sourceDir),
    targetDir: path.resolve(value.targetDir),
    stagingName: value.stagingName,
    createdAt: String(value.createdAt || ''),
    updatedAt: String(value.updatedAt || ''),
    notified: value.notified === true
  };
}

async function readRecords(journalPath) {
  let value;
  try {
    value = JSON.parse(await fsp.readFile(journalPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
  if (!value || value.version !== JOURNAL_VERSION || !Array.isArray(value.records)) return [];
  return value.records.map(normalizeRecord).filter(Boolean);
}

async function writeRecords(journalPath, records) {
  if (records.length === 0) {
    await fsp.rm(journalPath, { force: true });
    return;
  }
  await fsp.mkdir(path.dirname(journalPath), { recursive: true });
  const temporary = `${journalPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    // 先 fsync 再换名：这份日志就是为关机、断电准备的，不能换名后留下一个空文件。
    const handle = await fsp.open(temporary, 'wx');
    try {
      await handle.writeFile(`${JSON.stringify({ version: JOURNAL_VERSION, records }, null, 2)}\n`, 'utf8');
      await handle.sync().catch(() => {});
    } finally {
      await handle.close();
    }
    await replaceFile(temporary, journalPath);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

function createMigrationJournal({ journalPath, now = () => new Date().toISOString() } = {}) {
  if (!journalPath) throw new Error('迁移日志缺少存储路径。');
  // 当前这次迁移的暂存目录名；begin 之后 setPhase/finish 都作用在它上面。
  let current = '';
  // 读改写串行进行，不会互相覆盖。
  let queue = Promise.resolve();

  function mutate(change) {
    const result = queue.then(async () => {
      const records = await readRecords(journalPath);
      const next = change(records);
      if (next !== records) await writeRecords(journalPath, next);
      return next;
    });
    queue = result.catch(() => {});
    return result;
  }

  // 原位更新、新记录追加在末尾，记录顺序始终是迁移发生的先后。
  function upsert(records, record) {
    const safe = normalizeRecord(record);
    if (!safe) throw new Error('迁移日志记录不合法。');
    const index = records.findIndex(item => item.stagingName === safe.stagingName);
    if (index === -1) return [...records, safe];
    const next = records.slice();
    next[index] = safe;
    return next;
  }

  return {
    journalPath,
    async begin({ sourceDir, targetDir, stagingName }) {
      const time = now();
      await mutate(records => upsert(records, {
        phase: 'copying', sourceDir, targetDir, stagingName, createdAt: time, updatedAt: time
      }));
      current = stagingName;
    },
    async setPhase(phase) {
      if (!current) throw new Error('迁移日志尚未开始。');
      const name = current;
      await mutate(records => {
        const existing = records.find(item => item.stagingName === name);
        if (!existing) throw new Error('迁移日志里找不到这次迁移的记录。');
        return upsert(records, { ...existing, phase, updatedAt: now() });
      });
    },
    /** 这次迁移的记录完成使命（切换成功，或副本已处理并告知用户）。 */
    async finish() {
      const name = current;
      current = '';
      if (!name) return;
      await mutate(records => records.filter(item => item.stagingName !== name));
    },
    async list() {
      return readRecords(journalPath);
    },
    async remove(stagingName) {
      await mutate(records => records.filter(item => item.stagingName !== stagingName));
    },
    async markNotified(stagingName) {
      await mutate(records => {
        const existing = records.find(item => item.stagingName === stagingName);
        return existing ? upsert(records, { ...existing, notified: true }) : records;
      });
    }
  };
}

module.exports = { createMigrationJournal, MIGRATION_STAGING_PATTERN, JOURNAL_VERSION };
