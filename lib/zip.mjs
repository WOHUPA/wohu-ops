/**
 * 零第三方依赖纯 Node.js ZIP 解压器（支持 Store 与 Deflate 及 UTF-8 中文路径，防御路径穿越）。
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/**
 * 从缓冲区尾部定位 End of Central Directory (EOCD) 偏移。
 * @param {Buffer} buf ZIP 文件字节流
 * @returns {number}
 */
function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new Error("无效的 ZIP 压缩包：未找到目录结束标记。");
}

/**
 * 将 ZIP 字节流安全解压到目标目录，严格拦截 Zip Slip 路径穿越。
 * @param {Buffer} zipBuffer ZIP 原始字节
 * @param {string} destDir 目标解压目录
 */
export function extractZipBuffer(zipBuffer, destDir) {
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const eocdOffset = findEocdOffset(zipBuffer);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  let cursor = centralDirOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== CEN_SIG) {
      throw new Error("无效的 ZIP 压缩包：中央目录结构损坏。");
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
    cursor += 46 + fileNameLen + extraLen + commentLen;

    // 规范化并校验路径，禁止跳出目标解压目录
    const normalizedRel = rawName.replace(/\\/g, "/");
    if (!normalizedRel || normalizedRel.startsWith("/") || normalizedRel.includes("..")) {
      const candidate = path.resolve(resolvedDest, normalizedRel);
      if (!candidate.startsWith(resolvedDest + path.sep) && candidate !== resolvedDest) {
        throw new Error(`检测到不安全的压缩包路径: ${rawName}`);
      }
    }
    const outPath = path.resolve(resolvedDest, normalizedRel);
    if (!outPath.startsWith(resolvedDest + path.sep) && outPath !== resolvedDest) {
      throw new Error(`检测到不安全的压缩包路径: ${rawName}`);
    }

    if (normalizedRel.endsWith("/")) {
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== LOC_SIG) {
      throw new Error(`ZIP 条目头损坏: ${rawName}`);
    }
    const locNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const locExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let fileData;
    if (method === 0) {
      fileData = compressedSlice;
    } else if (method === 8) {
      fileData = zlib.inflateRawSync(compressedSlice);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (${method}): ${rawName}`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, fileData);
  }
}
