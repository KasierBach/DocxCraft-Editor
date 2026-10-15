// @vitest-environment node

import { createRequire } from 'node:module';
import { InflateRaw } from 'node:zlib';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

import { validateDocx } from '../docxValidation.ts';
import { extractDocxText } from '../docxText.ts';

const require = createRequire(import.meta.url);

async function archive(options: { text?: string; streamFiles?: boolean; compression?: 'STORE' | 'DEFLATE' } = {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', `<w:document><w:p><w:t>${options.text ?? 'Hello'}</w:t></w:p></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: options.compression ?? 'DEFLATE', streamFiles: options.streamFiles });
}

function central(buffer: Buffer, name: string) {
  for (let offset = 0; offset + 46 <= buffer.length; offset++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) continue;
    const length = buffer.readUInt16LE(offset + 28);
    if (buffer.subarray(offset + 46, offset + 46 + length).toString() === name) return offset;
  }
  throw new Error(`Missing fixture entry ${name}`);
}

// Observe real output, without replacing either inflater or validation.
async function measureInflation(action: () => Promise<unknown>) {
  const flate = require('jszip/lib/flate.js');
  const worker = flate.uncompressWorker;
  const push = InflateRaw.prototype.push;
  let bytes = 0;
  flate.uncompressWorker = function () {
    const instance = worker.call(this);
    const original = instance.push;
    instance.push = function (chunk: { data: Uint8Array }) {
      bytes += chunk.data.length;
      return original.call(this, chunk);
    };
    return instance;
  };
  InflateRaw.prototype.push = function (chunk, encoding) {
    if (chunk instanceof Uint8Array) bytes += chunk.byteLength;
    return push.call(this, chunk, encoding);
  };
  try {
    let rejected = false;
    try { await action(); } catch { rejected = true; }
    return { bytes, rejected };
  } finally {
    flate.uncompressWorker = worker;
    InflateRaw.prototype.push = push;
  }
}

describe('bounded DOCX archive processing', () => {
  it.each([
    ['upload admission', validateDocx],
    ['persisted text extraction', extractDocxText],
  ] as const)('stops forged-size inflation during %s, not only at worker end', async (_name, process) => {
    // Finite 1 MiB witness, never an unbounded payload.
    const buffer = await archive({ text: 'x'.repeat(1024 * 1024) });
    const entry = central(buffer, 'word/document.xml');
    const local = buffer.readUInt32LE(entry + 42);
    const compressed = buffer.readUInt32LE(entry + 20);
    buffer.writeUInt32LE(128, entry + 24);
    buffer.writeUInt32LE(128, local + 22);
    const result = await measureInflation(() => process(buffer));
    expect(result.rejected).toBe(true);
    // The native engine may produce one 16 KiB slab before observing its cap.
    expect(result.bytes).toBeLessThanOrEqual(compressed * 100 + 16 * 1024);
  });

  it('rejects undeclared central entries instead of letting a second reader find them', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<document/>');
    zip.file('hidden', 'hidden entry');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const end = buffer.length - 22;
    buffer.writeUInt16LE(3, end + 8);
    buffer.writeUInt16LE(3, end + 10); // Actual count is 4; required files remain declared.
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it('rejects local/central compression disagreement', async () => {
    const buffer = await archive();
    const local = buffer.readUInt32LE(central(buffer, 'word/document.xml') + 42);
    buffer.writeUInt16LE(0, local + 8);
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it('rejects local filename substitution despite a safe central filename', async () => {
    const buffer = await archive();
    const local = buffer.readUInt32LE(central(buffer, 'word/document.xml') + 42);
    buffer.write('../word/evil.docx', local + 30);
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it.each(['STORE', 'DEFLATE'] as const)('preserves %s documents with descriptors, Unicode and comments', async (compression) => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:p><w:t>Xin chào &amp; bạn</w:t></w:p>');
    zip.file('word/media/ảnh.txt', 'ảnh');
    zip.file('empty', '');
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression, streamFiles: true, comment: 'Bình thường' });
    await expect(validateDocx(buffer)).resolves.toBeUndefined();
    await expect(extractDocxText(buffer)).resolves.toBe('Xin chào & bạn');
  });

  it('observes real native output for a legitimate DEFLATE control', async () => {
    const buffer = await archive({ text: 'Actual output' });
    const result = await measureInflation(() => validateDocx(buffer));
    expect(result.rejected).toBe(false);
    expect(result.bytes).toBeGreaterThan('Actual output'.length);
  });

  it.each(['checksum', 'local offset', 'extra length', 'directory size', 'split disk', 'encrypted', 'ZIP64', 'required directory'])(
    'rejects corrupt %s metadata', async (kind) => {
      const buffer = await archive();
      const entry = central(buffer, 'word/document.xml');
      const local = buffer.readUInt32LE(entry + 42);
      const end = buffer.length - 22;
      switch (kind) {
        case 'checksum':
          buffer.writeUInt32LE(123, entry + 16);
          buffer.writeUInt32LE(123, local + 14);
          break;
        case 'local offset': buffer.writeUInt32LE(entry, entry + 42); break;
        case 'extra length': buffer.writeUInt16LE(65535, entry + 30); break;
        case 'directory size': buffer.writeUInt32LE(1, end + 12); break;
        case 'split disk': buffer.writeUInt16LE(1, end + 4); break;
        case 'encrypted': buffer.writeUInt16LE(1, entry + 8); break;
        case 'ZIP64': buffer.writeUInt32LE(0xffffffff, entry + 42); break;
        case 'required directory': buffer.writeUInt32LE(0x10, entry + 38); break;
      }
      await expect(validateDocx(buffer)).rejects.toThrow();
    },
  );

  it('preserves the Unicode Path extra-field encoding used without the UTF-8 flag', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:p><w:t>Hello</w:t></w:p>');
    zip.file('word/media/ảnh.txt', 'ảnh');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const entry = central(buffer, 'word/media/ảnh.txt');
    const local = buffer.readUInt32LE(entry + 42);
    buffer.writeUInt16LE(0, entry + 8);
    buffer.writeUInt16LE(0, local + 6);
    await expect(validateDocx(buffer)).resolves.toBeUndefined();
  });

  it('rejects corrupt data descriptors before processing their content', async () => {
    const buffer = await archive({ streamFiles: true });
    const entry = central(buffer, 'word/document.xml');
    const local = buffer.readUInt32LE(entry + 42);
    const descriptor = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28) + buffer.readUInt32LE(entry + 20);
    expect(buffer.readUInt32LE(descriptor)).toBe(0x08074b50);
    buffer.writeUInt32LE(999, descriptor + 8);
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it('rejects compressed trailing padding rather than inflating the ratio denominator', async () => {
    const original = await archive();
    const entry = central(original, 'word/document.xml');
    const local = original.readUInt32LE(entry + 42);
    const compressed = original.readUInt32LE(entry + 20);
    const dataEnd = local + 30 + original.readUInt16LE(local + 26) + original.readUInt16LE(local + 28) + compressed;
    const buffer = Buffer.concat([original.subarray(0, dataEnd), Buffer.from([0]), original.subarray(dataEnd)]);
    const movedEntry = central(buffer, 'word/document.xml');
    buffer.writeUInt32LE(compressed + 1, movedEntry + 20);
    buffer.writeUInt32LE(compressed + 1, local + 18);
    const end = buffer.length - 22;
    buffer.writeUInt32LE(buffer.readUInt32LE(end + 16) + 1, end + 16);
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it('accepts a descriptor without its optional signature', async () => {
    const original = await archive({ streamFiles: true });
    const entry = central(original, 'word/document.xml');
    const local = original.readUInt32LE(entry + 42);
    const descriptor = local + 30 + original.readUInt16LE(local + 26) + original.readUInt16LE(local + 28) + original.readUInt32LE(entry + 20);
    const buffer = Buffer.concat([original.subarray(0, descriptor), original.subarray(descriptor + 4)]);
    const end = buffer.length - 22;
    buffer.writeUInt32LE(buffer.readUInt32LE(end + 16) - 4, end + 16);
    await expect(validateDocx(buffer)).resolves.toBeUndefined();
  });

  it('rejects duplicate effective names rather than selecting different content across readers', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<document/>');
    zip.file('word/copyfile.xml', '<document/>');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const entry = central(buffer, 'word/copyfile.xml');
    const local = buffer.readUInt32LE(entry + 42);
    buffer.write('word/document.xml', entry + 46);
    buffer.write('word/document.xml', local + 30);
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it.each(['word/./document.xml', 'word//document.xml'])('rejects %s aliases that the editor normalizes onto the required document', async (alias) => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:p><w:t>Original</w:t></w:p>');
    zip.file(alias, '<w:p><w:t>Substituted</w:t></w:p>');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    expect(await (await JSZip.loadAsync(buffer)).file('word/document.xml')!.async('text')).toContain('Substituted');
    await expect(validateDocx(buffer)).rejects.toThrow();
  });

  it('does not strip a filename BOM and mistake a different part for word/document.xml', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('\ufeffword/document.xml', '<document/>');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    expect((await JSZip.loadAsync(buffer)).file('word/document.xml')).toBeNull();
    await expect(validateDocx(buffer)).rejects.toThrow(/missing required/i);
  });

  it('accepts an unsigned descriptor whose CRC equals the optional signature', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<document/>');
    zip.file('media.bin', Buffer.from([172, 10, 122, 213]));
    const original = await zip.generateAsync({ type: 'nodebuffer', streamFiles: true });
    const entry = central(original, 'media.bin');
    expect(original.readUInt32LE(entry + 16)).toBe(0x08074b50);
    const local = original.readUInt32LE(entry + 42);
    const descriptor = local + 30 + original.readUInt16LE(local + 26) + original.readUInt16LE(local + 28) + 4;
    const buffer = Buffer.concat([original.subarray(0, descriptor), original.subarray(descriptor + 4)]);
    const end = buffer.length - 22;
    buffer.writeUInt32LE(buffer.readUInt32LE(end + 16) - 4, end + 16);
    const control = await JSZip.loadAsync(buffer, { checkCRC32: true });
    expect(await control.file('media.bin')!.async('nodebuffer')).toEqual(Buffer.from([172, 10, 122, 213]));
    await expect(validateDocx(buffer)).resolves.toBeUndefined();
  });
});
