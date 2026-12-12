// 使用 bigint 统计值，不截断文件标识或时间精度。外部编辑器和备份工具可能
// 保留 mtime 和字节数，原地改写要看 ctime，替换文件还要看设备和文件标识。
function fileStamp(stats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

// 有些卷的时间只精确到秒。读取发生在最后一次写入的同一时间刻度内时，
// 同长度的再次写入可能拿到完全相同的签名。为粗粒度时钟留出两秒余量。
function mayShareTimestamp(stats, readAt) {
  return Number(stats.ctimeNs / 1000000n) >= readAt - 2000;
}

module.exports = { fileStamp, mayShareTimestamp };
