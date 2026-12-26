const { isAscii, isUtf8, transcode } = require('node:buffer');

function canTranscode(size) {
  return size >= 4096 && size <= 2 * 1024 * 1024 && typeof transcode === 'function';
}

// 大段中文直接从 UTF-8 构造 V8 字符串开销较高。ICU 可先批量转为
// UTF-16，单次转换最多另分配 4 MiB。纯 ASCII、短文本和损坏的 UTF-8
// 仍按 Buffer 的原有规则解码（含 BOM 保留和替换字符）。
function decodeUtf8(bytes) {
  if (canTranscode(bytes.length) && !isAscii(bytes) && isUtf8(bytes)) {
    return transcode(bytes, 'utf8', 'utf16le').toString('utf16le');
  }
  return bytes.toString('utf8');
}

// V8 的子串和拼接串可能引用整篇原文。缓存短文本时仅复制需要的 UTF-16
// 码元，保留代理项（包括被预览长度上限截开的字符）。
function detached(text) {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

module.exports = { detached, decodeUtf8, canTranscode };
