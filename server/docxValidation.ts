import { crc32, inflateRaw } from 'node:zlib';

const REQUIRED_ENTRIES = ['[Content_Types].xml', 'word/document.xml'];
const MAX_ZIP_ENTRIES = 10_000;
const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 100;

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const END_OF_CENTRAL_DIRECTORY_LENGTH = 22;
const MAX_ZIP_COMMENT_LENGTH = 0xffff;
const CENTRAL_DIRECTORY_ENTRY_LENGTH = 46;
const ZIP64_LOCATOR_LENGTH = 20;
const STORED_COMPRESSION_METHOD = 0;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

type ZipEntrySummary = {
  name: string;
  rawName: Uint8Array;
  flags: number;
  checksum: number;
  localOffset: number;
  directoryOffset: number;
  directory: boolean;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
};

/**
 * Bind one exact central directory before processing any entry payload.
 */
function readZipEntrySummaries(buffer: Uint8Array): ZipEntrySummary[] {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const endOfCentralDirectoryOffset = findEndOfCentralDirectory(view);

  if (
    endOfCentralDirectoryOffset >= ZIP64_LOCATOR_LENGTH &&
    view.getUint32(endOfCentralDirectoryOffset - ZIP64_LOCATOR_LENGTH, true) ===
      ZIP64_LOCATOR_SIGNATURE
  ) {
    throw new Error('DOCX archive uses unsupported ZIP64 extensions.');
  }

  const entryCount = view.getUint16(endOfCentralDirectoryOffset + 10, true);
  const directorySize = view.getUint32(endOfCentralDirectoryOffset + 12, true);
  const directoryOffset = view.getUint32(endOfCentralDirectoryOffset + 16, true);

  if (entryCount > MAX_ZIP_ENTRIES) throw new Error('DOCX archive has too many entries.');
  if (view.getUint16(endOfCentralDirectoryOffset + 4, true) !== 0 ||
      view.getUint16(endOfCentralDirectoryOffset + 6, true) !== 0 ||
      view.getUint16(endOfCentralDirectoryOffset + 8, true) !== entryCount) {
    throw new Error('Invalid DOCX archive.');
  }

  if (
    entryCount === UINT16_MAX ||
    directorySize === UINT32_MAX ||
    directoryOffset === UINT32_MAX
  ) {
    throw new Error('DOCX archive uses unsupported ZIP64 extensions.');
  }

  if (
    directoryOffset + directorySize !== endOfCentralDirectoryOffset
  ) {
    throw new Error('Invalid DOCX archive.');
  }

  return readCentralDirectoryEntries(view, directoryOffset, entryCount, endOfCentralDirectoryOffset);
}

function findEndOfCentralDirectory(view: DataView) {
  const lastPossibleOffset = view.byteLength - END_OF_CENTRAL_DIRECTORY_LENGTH;
  const firstPossibleOffset = Math.max(
    0,
    view.byteLength - (END_OF_CENTRAL_DIRECTORY_LENGTH + MAX_ZIP_COMMENT_LENGTH),
  );

  for (let offset = lastPossibleOffset; offset >= firstPossibleOffset; offset -= 1) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      if (offset + 22 + view.getUint16(offset + 20, true) !== view.byteLength) {
        throw new Error('Invalid DOCX archive.');
      }
      return offset;
    }
  }

  throw new Error('Invalid DOCX archive.');
}

function readCentralDirectoryEntries(view: DataView, offset: number, entryCount: number, end: number) {
  // Filename BOMs are bytes of the name, not a text-document encoding marker.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const entries: ZipEntrySummary[] = [];
  const directoryOffset = offset;

  for (let index = 0; index < entryCount; index += 1) {
    if (
      offset + CENTRAL_DIRECTORY_ENTRY_LENGTH > end ||
      view.getUint32(offset, true) !== CENTRAL_DIRECTORY_ENTRY_SIGNATURE
    ) {
      throw new Error('Invalid DOCX archive.');
    }

    const method = view.getUint16(offset + 10, true);
    const flags = view.getUint16(offset + 8, true);
    const checksum = view.getUint32(offset + 16, true);
    const localOffset = view.getUint32(offset + 42, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + CENTRAL_DIRECTORY_ENTRY_LENGTH;

    const nextOffset = nameStart + nameLength + extraLength + commentLength;
    if (nextOffset > end || view.getUint16(offset + 34, true) !== 0 ||
        (flags & ~0x080e) !== 0 || (method !== 0 && method !== 8)) {
      throw new Error('Invalid DOCX archive.');
    }

    if (compressedSize === UINT32_MAX || uncompressedSize === UINT32_MAX || localOffset === UINT32_MAX) {
      throw new Error('DOCX archive uses unsupported ZIP64 extensions.');
    }

    const rawName = new Uint8Array(view.buffer, view.byteOffset + nameStart, nameLength);
    let name = decoder.decode(rawName);
    const extraEnd = nameStart + nameLength + extraLength;
    for (let extra = nameStart + nameLength; extra < extraEnd;) {
      if (extra + 4 > extraEnd) throw new Error('Invalid DOCX archive.');
      const tag = view.getUint16(extra, true);
      const size = view.getUint16(extra + 2, true);
      extra += 4;
      if (extra + size > extraEnd || tag === 1) throw new Error('Invalid DOCX archive.');
      // Match ZIP's CRC-validated Unicode Path override used by existing readers.
      if (tag === 0x7075 && !(flags & 0x0800) && size >= 5 &&
          view.getUint8(extra) === 1 && view.getUint32(extra + 1, true) === crc32(rawName)) {
        name = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + extra + 5, size - 5));
      }
      extra += size;
    }
    entries.push({
      name, rawName, flags, checksum, localOffset, directoryOffset,
      directory: name.endsWith('/') || (view.getUint32(offset + 38, true) & 0x10) !== 0,
      method,
      compressedSize,
      uncompressedSize,
    });

    offset = nextOffset;
  }
  if (offset !== end) throw new Error('Invalid DOCX archive.');
  return entries;
}

function readSafeEntries(buffer: Uint8Array) {
  const entries = readZipEntrySummaries(buffer);

  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error('DOCX archive has too many entries.');
  }
  if (entries.some((entry) => entry.name.replaceAll('\\', '/').split('/').some((part) => part === '..' || part === '.') ||
      entry.name.startsWith('/') || entry.name.includes('//') || entry.name.includes('\0'))) {
    throw new Error('DOCX archive contains an unsafe path.');
  }
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) throw new Error('Invalid DOCX archive.');

  let compressedBytes = 0;
  let uncompressedBytes = 0;
  for (const entry of entries) {
    compressedBytes += entry.compressedSize;
    uncompressedBytes += entry.uncompressedSize;

    if (
      entry.method !== STORED_COMPRESSION_METHOD &&
      entry.compressedSize > 0 &&
      entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw new Error('DOCX archive expands beyond the safe limit.');
    }
  }

  if (
    uncompressedBytes > MAX_UNCOMPRESSED_BYTES ||
    (compressedBytes > 0 && uncompressedBytes / compressedBytes > MAX_COMPRESSION_RATIO)
  ) {
    throw new Error('DOCX archive expands beyond the safe limit.');
  }

  // Every local record must identify the same entry and occupy a separate span.
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const spans = entries.map((entry) => readEntrySpan(view, entry));
  spans.sort((a, b) => a.start - b.start);
  if (spans.some((span, index) => index > 0 && span.start < spans[index - 1].end)) {
    throw new Error('Invalid DOCX archive.');
  }
  return entries;
}

function readEntrySpan(view: DataView, entry: ZipEntrySummary) {
  const start = entry.localOffset;
  if (start + 30 > entry.directoryOffset || view.getUint32(start, true) !== 0x04034b50 ||
      view.getUint16(start + 6, true) !== entry.flags || view.getUint16(start + 8, true) !== entry.method) {
    throw new Error('Invalid DOCX archive.');
  }
  const nameLength = view.getUint16(start + 26, true);
  const dataStart = start + 30 + nameLength + view.getUint16(start + 28, true);
  let end = dataStart + entry.compressedSize;
  if (end > entry.directoryOffset || nameLength !== entry.rawName.length ||
      entry.rawName.some((byte, index) => view.getUint8(start + 30 + index) !== byte)) {
    throw new Error('Invalid DOCX archive.');
  }
  const descriptor = Boolean(entry.flags & 8);
  for (const [offset, expected] of [[14, entry.checksum], [18, entry.compressedSize], [22, entry.uncompressedSize]]) {
    const actual = view.getUint32(start + offset, true);
    if (actual !== expected && !(descriptor && actual === 0)) throw new Error('Invalid DOCX archive.');
  }
  if (descriptor) {
    const matches = (offset: number) => offset + 12 <= entry.directoryOffset &&
      view.getUint32(offset, true) === entry.checksum &&
      view.getUint32(offset + 4, true) === entry.compressedSize &&
      view.getUint32(offset + 8, true) === entry.uncompressedSize;
    // A real CRC can equal the optional signature; check all three fields first.
    if (!matches(end)) {
      if (end + 4 > entry.directoryOffset || view.getUint32(end, true) !== 0x08074b50 || !matches(end + 4)) {
        throw new Error('Invalid DOCX archive.');
      }
      end += 4;
    }
    end += 12;
  }
  return { start, dataStart, end };
}

async function inflateEntry(buffer: Uint8Array, entry: ZipEntrySummary) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const { dataStart } = readEntrySpan(view, entry);
  const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  let output: Uint8Array = compressed;
  if (entry.method === 8) {
    output = await new Promise<Buffer>((resolve, reject) => {
      // Convenience API enforces the cap; createInflateRaw alone does not.
      // Work may overshoot by one 16 KiB output slab, not the entire stream.
      inflateRaw(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize), info: true }, (error, result) => {
        if (error) { reject(new Error('Invalid DOCX archive.')); return; }
        // Node's info:true result is not represented by @types/node's callback overload.
        const inflated = result as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        if (inflated.engine.bytesWritten !== compressed.length) { reject(new Error('Invalid DOCX archive.')); return; }
        resolve(inflated.buffer);
      });
    });
  }
  if (output.length !== entry.uncompressedSize || crc32(output) !== entry.checksum) {
    throw new Error('Invalid DOCX archive.');
  }
  return output;
}

/** Also bounds old persisted bytes used by search and version comparison. */
export async function readDocxEntry(buffer: Uint8Array, name: string) {
  const entry = readSafeEntries(buffer).find((candidate) => candidate.name === name && !candidate.directory);
  return entry ? inflateEntry(buffer, entry) : undefined;
}

export async function validateDocx(buffer: Uint8Array) {
  const entries = readSafeEntries(buffer);
  if (REQUIRED_ENTRIES.some((name) => !entries.some((entry) => entry.name === name && !entry.directory))) {
    throw new Error('DOCX archive is missing required files.');
  }
  // Sequential validation avoids an inflater/allocation burst across all entries.
  for (const entry of entries) await inflateEntry(buffer, entry);
}
