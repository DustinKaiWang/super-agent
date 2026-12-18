/**
 * doc-cad-reader / Wave 1A —— 零依赖 ZIP 只读引擎 + XML 文本工具
 *
 * 设计目标：
 *  - 100% 纯 Node >= 22 ESM，仅使用内置模块（node:zlib）。
 *  - 只读（不做写入/打包），支持 method 0（Stored）与 method 8（Deflate）。
 *  - 安全优先：拒绝绝对路径与 `..` 路径穿越；对每个条目解压体积做硬上限（防 Zip Bomb）。
 *
 * 注意：这是给「Office Open XML 容器」用的轻量实现，不做 ZIP64、加密、分卷等高级特性，
 * 遇到时给出明确中文错误，而不是静默产出错误数据。
 */

import zlib from 'node:zlib';

/** 单个条目解压后的默认体积上限（32MB），防止 Zip Bomb。 */
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;

const SIG_EOCD = 0x06054b50; // End Of Central Directory
const SIG_CENTRAL = 0x02014b50; // Central Directory File Header
const SIG_LOCAL = 0x04034b50; // Local File Header

const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;

/* -------------------------------------------------------------------------- */
/* CRC32                                                                      */
/* -------------------------------------------------------------------------- */

let crcTableCache = null;

function getCrcTable() {
  if (crcTableCache) return crcTableCache;
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  crcTableCache = table;
  return table;
}

/** 标准 CRC-32（ZIP / PNG 使用），返回无符号 32 位整数。 */
export function crc32(buffer) {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = table[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* -------------------------------------------------------------------------- */
/* 路径安全                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 校验 ZIP 条目路径，拒绝绝对路径与 `..` 路径穿越。
 * 返回规范化后的相对路径（正斜杠）。
 */
export function assertSafeEntryPath(entryName) {
  const raw = String(entryName ?? '');
  const normalized = raw.replace(/\\/g, '/').trim();
  if (!normalized) {
    throw new Error('ZIP 条目路径为空，已拒绝解析');
  }
  if (normalized.startsWith('/')) {
    throw new Error(`ZIP 条目路径被拒绝（绝对路径）: ${raw}`);
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`ZIP 条目路径被拒绝（带盘符的绝对路径）: ${raw}`);
  }
  if (normalized.includes('\0')) {
    throw new Error(`ZIP 条目路径被拒绝（含非法字符）: ${raw}`);
  }
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new Error(`ZIP 条目路径被拒绝（路径穿越 ..）: ${raw}`);
  }
  return normalized.replace(/^\.\//, '');
}

/* -------------------------------------------------------------------------- */
/* 中央目录解析                                                                */
/* -------------------------------------------------------------------------- */

function findEocdOffset(buffer) {
  const lowest = Math.max(0, buffer.length - EOCD_MIN_SIZE - MAX_COMMENT_SIZE);
  for (let i = buffer.length - EOCD_MIN_SIZE; i >= lowest; i -= 1) {
    if (buffer.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

function decodeEntryName(bytes, flags) {
  // 通用标志位 11 (0x800) 表示文件名为 UTF-8；否则按 UTF-8 尽力解码（ASCII 完全一致）。
  if (flags & 0x800) return bytes.toString('utf8');
  const utf8 = bytes.toString('utf8');
  if (Buffer.from(utf8, 'utf8').equals(bytes)) return utf8;
  return bytes.toString('latin1');
}

/**
 * 解析 ZIP 的中央目录，返回条目索引。
 *
 * @param {Buffer} buffer 完整 ZIP 字节
 * @returns {{ entries: Map<string, object>, list: object[], size: number, comment: string }}
 */
export function readZipIndex(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('readZipIndex 需要传入 Buffer');
  }
  if (buffer.length < EOCD_MIN_SIZE) {
    throw new Error(`不是合法的 ZIP 文件：体积仅 ${buffer.length} 字节，小于最小 EOCD 长度`);
  }
  const eocd = findEocdOffset(buffer);
  if (eocd < 0) {
    throw new Error('ZIP 结构损坏：未找到中央目录结束记录（EOCD）');
  }

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const commentLength = buffer.readUInt16LE(eocd + 20);

  if (totalEntries === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的 Office 文档');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new Error('ZIP 结构损坏：中央目录越界');
  }

  const entries = new Map();
  const list = [];
  let cursor = centralOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buffer.length) {
      throw new Error(`ZIP 结构损坏：第 ${i + 1} 个中央目录条目越界`);
    }
    if (buffer.readUInt32LE(cursor) !== SIG_CENTRAL) {
      throw new Error(`ZIP 结构损坏：第 ${i + 1} 个中央目录条目签名不匹配`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const entryCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const entryCommentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameBytes = buffer.subarray(nameStart, nameStart + nameLength);
    const rawName = decodeEntryName(nameBytes, flags);
    const entryPath = assertSafeEntryPath(rawName);

    if (flags & 0x1) {
      throw new Error(`不支持加密的 ZIP 条目: ${rawName}`);
    }

    const entry = {
      path: entryPath,
      rawPath: rawName,
      method,
      flags,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };
    if (entries.has(entryPath)) {
      throw new Error(`ZIP 中存在重复条目: ${entryPath}`);
    }
    entries.set(entryPath, entry);
    list.push(entry);

    cursor = nameStart + nameLength + extraLength + entryCommentLength;
  }

  return {
    entries,
    list,
    size: buffer.length,
    comment: commentLength > 0
      ? buffer.subarray(eocd + EOCD_MIN_SIZE, eocd + EOCD_MIN_SIZE + commentLength).toString('utf8')
      : '',
  };
}

/* -------------------------------------------------------------------------- */
/* 条目读取                                                                    */
/* -------------------------------------------------------------------------- */

function isTooLargeError(error) {
  if (!error) return false;
  if (error.code === 'ERR_BUFFER_TOO_LARGE') return true;
  return /larger than|Cannot create a Buffer larger/i.test(String(error.message ?? ''));
}

/**
 * 读取并解压单个条目为 Buffer。
 *
 * @param {Buffer} buffer 完整 ZIP 字节
 * @param {object} index readZipIndex 的返回值
 * @param {string} entryPath 条目路径
 * @param {{ maxEntryBytes?: number }} [options]
 * @returns {Buffer}
 */
export function readZipEntryBuffer(buffer, index, entryPath, options = {}) {
  const maxBytes = options.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const entry = index?.entries?.get?.(entryPath);
  if (!entry) {
    throw new Error(`ZIP 中不存在条目: ${entryPath}`);
  }
  const localOffset = entry.localHeaderOffset;
  if (localOffset + 30 > buffer.length) {
    throw new Error(`ZIP 结构损坏：条目本地文件头越界 (${entryPath})`);
  }
  if (buffer.readUInt32LE(localOffset) !== SIG_LOCAL) {
    throw new Error(`ZIP 结构损坏：条目本地文件头签名不匹配 (${entryPath})`);
  }
  const nameLength = buffer.readUInt16LE(localOffset + 26);
  const extraLength = buffer.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new Error(`ZIP 结构损坏：条目数据区越界 (${entryPath})`);
  }
  const compressed = buffer.subarray(dataStart, dataEnd);

  let output;
  if (entry.method === 0) {
    if (compressed.length > maxBytes) {
      throw new Error(
        `ZIP 条目 ${entryPath} 体积 ${compressed.length} 字节超过安全上限 ${maxBytes} 字节（疑似 Zip Bomb），已拒绝解析`,
      );
    }
    output = Buffer.from(compressed);
  } else if (entry.method === 8) {
    if (entry.uncompressedSize > maxBytes) {
      throw new Error(
        `ZIP 条目 ${entryPath} 声明解压后 ${entry.uncompressedSize} 字节，超过安全上限 ${maxBytes} 字节（疑似 Zip Bomb），已拒绝解析`,
      );
    }
    try {
      output = zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes });
    } catch (error) {
      if (isTooLargeError(error)) {
        throw new Error(
          `ZIP 条目 ${entryPath} 解压体积超过安全上限 ${maxBytes} 字节（疑似 Zip Bomb），已拒绝解析`,
        );
      }
      throw new Error(`ZIP 条目 ${entryPath} 解压失败: ${error.message}`);
    }
  } else {
    throw new Error(`不支持的 ZIP 压缩方法 ${entry.method} (${entryPath})，仅支持 Stored(0) 与 Deflate(8)`);
  }

  if (entry.crc32 && output.length > 0 && crc32(output) !== entry.crc32) {
    throw new Error(`ZIP 条目 ${entryPath} CRC32 校验失败，文件可能已损坏`);
  }
  return output;
}

/**
 * 读取单个条目并按 UTF-8 解码为文本。
 *
 * @param {Buffer} buffer 完整 ZIP 字节
 * @param {object} index readZipIndex 的返回值
 * @param {string} entryPath 条目路径
 * @param {{ maxEntryBytes?: number }} [options]
 * @returns {string}
 */
export function readZipEntryText(buffer, index, entryPath, options = {}) {
  return readZipEntryBuffer(buffer, index, entryPath, options).toString('utf8');
}

/* -------------------------------------------------------------------------- */
/* XML 工具                                                                    */
/* -------------------------------------------------------------------------- */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

/** 解码 XML 实体（含十进制 `&#123;` 与十六进制 `&#x1F600;`）。 */
export function decodeXmlEntities(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}

/** 去掉 XML/HTML 标签，只保留文本节点（不做实体解码，实体请交给 decodeXmlEntities）。 */
export function stripXmlTags(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/<[^>]*>/g, '');
}
