"use strict";

const DriveLogBackupZip = (() => {
  const DATA_ENTRY = "phev-migration.json";
  const COMPLETE_ENTRY = "complete";
  const LOG_DIRECTORY = "logs/";
  const LOG_ENTRY = /^logs\/[A-Za-z0-9_-]{1,160}_raw\.jsonl$/;
  const MAX_NAME_BYTES = 175;
  const MAX_METADATA_BYTES = 64 * 1024 ** 2;
  const MAX_BYTES = 1024 ** 3;
  const MAX_ENTRIES = 4096;
  const CHUNK_BYTES = 16 * 1024;
  // "PHEVMIG2\n" in ASCII bytes (no TextEncoder dependency for vm sandbox compatibility).
  const PROTECTED_MAGIC = Uint8Array.from([0x50, 0x48, 0x45, 0x56, 0x4d, 0x49, 0x47, 0x32, 0x0a]);

  const END_SIGNATURE = 0x06054b50;
  const CENTRAL_SIGNATURE = 0x02014b50;
  const LOCAL_SIGNATURE = 0x04034b50;
  const DESCRIPTOR_SIGNATURE = 0x08074b50;
  const END_BYTES = 22;
  const CENTRAL_BYTES = 46;
  const LOCAL_BYTES = 30;
  const STORED = 0;
  const DEFLATE = 8;
  const HAS_DESCRIPTOR = 0x0008;
  const UINT16_MAX = 0xffff;
  const UINT32_MAX = 0xffffffff;

  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    for (let bit = 0; bit < 8; bit++) {
      index = (index >>> 1) ^ ((index & 1) ? 0xedb88320 : 0);
    }
    return index;
  });

  function check(condition, message) {
    if (!condition) throw new Error(message);
  }

  function u16(view, offset) { return view.getUint16(offset, true); }
  function u32(view, offset) { return view.getUint32(offset, true); }

  async function read(file, offset, length, limit = file.size) {
    check(offset >= 0 && length >= 0 && offset + length <= limit, "Truncated ZIP record");
    const bytes = await file.slice(offset, offset + length).arrayBuffer();
    check(bytes.byteLength === length, "Truncated ZIP record");
    return new DataView(bytes);
  }

  async function readEnd(file) {
    const last = await read(file, file.size - END_BYTES, END_BYTES);
    if (u32(last, 0) === END_SIGNATURE && u16(last, 20) === 0) {
      return { record: last, offset: file.size - END_BYTES };
    }

    // ZIP comments are at most 65535 bytes. Prefer the fixed tail for Java exports.
    const start = Math.max(0, file.size - END_BYTES - UINT16_MAX);
    const tail = await read(file, start, file.size - start);
    for (let index = tail.byteLength - END_BYTES - 1; index >= 0; index--) {
      if (u32(tail, index) === END_SIGNATURE && index + END_BYTES + u16(tail, index + 20) === tail.byteLength) {
        return { record: new DataView(tail.buffer, index, END_BYTES), offset: start + index };
      }
    }
    throw new Error("ZIP end record is missing or truncated");
  }

  function checkExtra(view, offset) {
    while (offset < view.byteLength) {
      check(offset + 4 <= view.byteLength, "Truncated ZIP extra field");
      check(u16(view, offset) !== 1, "ZIP64 is unsupported");
      offset += 4 + u16(view, offset + 2);
      check(offset <= view.byteLength, "Truncated ZIP extra field");
    }
  }

  function readName(view, length) {
    return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset, length));
  }

  async function readDirectory(file) {
    const { record, offset: endOffset } = await readEnd(file);
    const diskCount = u16(record, 8);
    const count = u16(record, 10);
    const size = u32(record, 12);
    const start = u32(record, 16);
    check(count !== UINT16_MAX && diskCount !== UINT16_MAX && size !== UINT32_MAX && start !== UINT32_MAX,
      "ZIP64 is unsupported");
    check(u16(record, 4) === 0 && u16(record, 6) === 0 && diskCount === count, "Multi-disk ZIP is unsupported");
    check(count <= MAX_ENTRIES, "ZIP exceeds the supported entry count");
    check(start + size === endOffset, "Invalid ZIP central directory bounds");

    const entries = new Map();
    let position = start;
    let total = 0;
    for (let index = 0; index < count; index++) {
      const header = await read(file, position, CENTRAL_BYTES, endOffset);
      check(u32(header, 0) === CENTRAL_SIGNATURE, "Invalid ZIP central directory entry");
      const flags = u16(header, 8);
      const method = u16(header, 10);
      const crc = u32(header, 16);
      const compressedSize = u32(header, 20);
      const size = u32(header, 24);
      const nameLength = u16(header, 28);
      const extraLength = u16(header, 30);
      const commentLength = u16(header, 32);
      const disk = u16(header, 34);
      const offset = u32(header, 42);
      check(compressedSize !== UINT32_MAX && size !== UINT32_MAX && offset !== UINT32_MAX && disk !== UINT16_MAX,
        "ZIP64 is unsupported");
      check(disk === 0, "Multi-disk ZIP is unsupported");
      check((flags & 0x2041) === 0, "Encrypted ZIP entries are unsupported");
      check(method === STORED || method === DEFLATE, "Unsupported ZIP compression method");
      check((flags & ~(0x0808 | (method === DEFLATE ? 0x0006 : 0))) === 0, "Unsupported ZIP entry flags");
      check(method !== STORED || compressedSize === size, "Invalid stored ZIP size");
      check(nameLength > 0 && nameLength <= MAX_NAME_BYTES, "Invalid backup ZIP entry name");

      const fieldsStart = position + CENTRAL_BYTES;
      position = fieldsStart + nameLength + extraLength + commentLength;
      check(position <= endOffset, "Truncated ZIP central directory entry");
      const fields = await read(file, fieldsStart, nameLength + extraLength, endOffset);
      const name = readName(fields, nameLength);
      checkExtra(fields, nameLength);
      check(name === DATA_ENTRY || name === COMPLETE_ENTRY || name === LOG_DIRECTORY || LOG_ENTRY.test(name),
        "Invalid backup ZIP entry name");
      check(!entries.has(name), "Duplicate backup ZIP entry");
      check(name !== DATA_ENTRY || size <= MAX_METADATA_BYTES, "Backup metadata exceeds the supported size");
      check((name !== COMPLETE_ENTRY && name !== LOG_DIRECTORY) || size === 0, "Invalid empty backup ZIP entry");
      total += size;
      check(total <= MAX_BYTES, "ZIP exceeds the supported decompressed size");
      entries.set(name, { name, offset, flags, method, crc, compressedSize, size });
    }
    check(position === endOffset, "Invalid ZIP central directory size");
    return { entries, start };
  }

  async function readLocalEntry(file, entry, end) {
    const header = await read(file, entry.offset, LOCAL_BYTES, end);
    check(u32(header, 0) === LOCAL_SIGNATURE, "Invalid ZIP local header");
    check(u16(header, 6) === entry.flags && u16(header, 8) === entry.method, "Inconsistent ZIP local header");
    const descriptor = (entry.flags & HAS_DESCRIPTOR) !== 0;
    const localCrc = u32(header, 14);
    const localCompressed = u32(header, 18);
    const localSize = u32(header, 22);
    check(localCompressed !== UINT32_MAX && localSize !== UINT32_MAX, "ZIP64 is unsupported");
    check((localCrc === entry.crc || (descriptor && localCrc === 0)) &&
      (localCompressed === entry.compressedSize || (descriptor && localCompressed === 0)) &&
      (localSize === entry.size || (descriptor && localSize === 0)), "Inconsistent ZIP local sizes or CRC");

    const nameLength = u16(header, 26);
    const extraLength = u16(header, 28);
    check(nameLength === entry.name.length, "Inconsistent ZIP local entry name");
    const fieldsStart = entry.offset + LOCAL_BYTES;
    const fields = await read(file, fieldsStart, nameLength + extraLength, end);
    check(readName(fields, nameLength) === entry.name, "Inconsistent ZIP local entry name");
    checkExtra(fields, nameLength);
    entry.dataStart = fieldsStart + nameLength + extraLength;
    const dataEnd = entry.dataStart + entry.compressedSize;
    const remaining = end - dataEnd;
    if (!descriptor) {
      check(remaining === 0, "Invalid ZIP entry boundaries");
      return;
    }

    // The entry boundary disambiguates an unsigned descriptor whose CRC equals the signature.
    check(remaining === 12 || remaining === 16, "Invalid ZIP data descriptor bounds");
    const footer = await read(file, dataEnd, remaining, end);
    const start = remaining === 16 ? 4 : 0;
    check((start === 0 || u32(footer, 0) === DESCRIPTOR_SIGNATURE) && u32(footer, start) === entry.crc &&
      u32(footer, start + 4) === entry.compressedSize && u32(footer, start + 8) === entry.size,
    "Inconsistent ZIP data descriptor");
  }

  function readPayload(file, entry, length = entry.compressedSize, onReadError) {
    let position = entry.dataStart;
    const end = position + length;
    return new ReadableStream({
      async pull(controller) {
        if (position === end) {
          controller.close();
          return;
        }
        const chunkLength = Math.min(CHUNK_BYTES, end - position);
        const bytes = await read(file, position, chunkLength, end).catch(error => {
          onReadError?.(error);
          throw error;
        });
        position += chunkLength;
        controller.enqueue(new Uint8Array(bytes.buffer));
      },
    });
  }

  function inflate(source) {
    return source.pipeThrough(new DecompressionStream("deflate-raw"));
  }

  async function acceptsDeflate(source) {
    try {
      for await (const _ of inflate(source)) {
        // The decoder's end status is enough here. Discard output as it arrives.
      }
      return true;
    } catch {
      return false;
    }
  }

  let checkDeflatePrefix;
  async function needsDeflatePrefixCheck() {
    const sample = (...bytes) => new Blob([Uint8Array.from(bytes)]).stream();
    const ignoresTrailingBytes = await acceptsDeflate(sample(3, 0, 42));
    if (ignoresTrailingBytes) {
      check(!(await acceptsDeflate(sample(3))), "ZIP decoder cannot verify the end of a DEFLATE stream");
    }
    return ignoresTrailingBytes;
  }

  function streamEntry(file, entry) {
    const source = readPayload(file, entry);
    const payload = entry.method === DEFLATE ? inflate(source) : source;
    let size = 0;
    let crc = UINT32_MAX;
    return payload.pipeThrough(new TransformStream({
      transform(bytes, controller) {
        size += bytes.byteLength;
        check(size <= entry.size, "ZIP entry exceeds its declared decompressed size");
        for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
        controller.enqueue(bytes);
      },
      async flush() {
        check(size === entry.size, "ZIP entry decompressed size mismatch");
        check(((crc ^ UINT32_MAX) >>> 0) === entry.crc, "ZIP entry CRC mismatch");
        if (entry.method === DEFLATE && await (checkDeflatePrefix ??= needsDeflatePrefixCheck())) {
          // A complete stream that also decodes without its last byte ended before the ZIP entry did.
          let readError;
          const prefix = readPayload(file, entry, entry.compressedSize - 1, error => { readError = error; });
          const completePrefix = await acceptsDeflate(prefix);
          if (readError) throw readError;
          check(!completePrefix, "Unexpected bytes after ZIP DEFLATE stream");
        }
      },
    }));
  }

  async function consumeEntry(file, entry, consume) {
    for await (const bytes of streamEntry(file, entry)) consume(bytes);
  }

  async function readMetadata(file, entry, hasLogs) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text = [];
    function decode(bytes, stream) {
      try {
        text.push(decoder.decode(bytes, { stream }));
      } catch {
        throw new Error("Invalid backup metadata encoding");
      }
    }

    await consumeEntry(file, entry, bytes => decode(bytes, true));
    decode(undefined, false);
    let metadata;
    try {
      metadata = JSON.parse(text.join(""));
    } catch {
      throw new Error("Invalid backup metadata JSON");
    }
    const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const records = (value, validate) => Array.isArray(value) &&
      value.every(record => object(record) && validate(record));
    const schemaSupported = value => !Object.hasOwn(value, "schemaVersion") || value.schemaVersion === 1;
    const tripText = ["tripId", "dateLabel", "tireId"];
    const tripNumbers = ["startedAtEpochMs", "endedAtEpochMs", "distKm", "evRatioPct", "combKmPerL", "evKmPerKwh"];
    const tripSupported = record => tripText.every(key => typeof record[key] === "string") &&
      tripNumbers.every(key => Number.isFinite(record[key]));
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const liveRecord = record => typeof record.id === "string" && uuid.test(record.id) && record.demo === false;
    const runSupported = record => liveRecord(record) && object(record.condition) &&
      Number.isFinite(record.startedAtMs) && Number.isFinite(record.distanceKm) && Number.isFinite(record.durationSec);
    const caseSupported = record => liveRecord(record) && typeof record.name === "string" &&
      Array.isArray(record.recordIds) && record.recordIds.every(id => typeof id === "string");
    check(object(metadata) && metadata.version === 1, "Unsupported backup metadata version");
    const { history, runs, cases, settings } = metadata;
    // Kotlin omits default values, including schemaVersion 1 and an empty trips list.
    check(object(history) && schemaSupported(history) && object(history.meta) && schemaSupported(history.meta) &&
      typeof history.meta.deviceId === "string" && history.meta.deviceId.trim() !== "" &&
      (!Object.hasOwn(history, "trips") || records(history.trips, tripSupported)), "Invalid or unsupported backup history schema");
    check(records(runs, runSupported) && records(cases, caseSupported) &&
      (settings == null || object(settings)) && (!hasLogs || object(settings)),
      "Invalid backup metadata structure");
    return metadata;
  }

  async function open(file) {
    check(file instanceof Blob, "Expected a backup File or Blob");
    check(file.size <= MAX_BYTES, "Backup ZIP exceeds the supported size");
    if (file.size >= PROTECTED_MAGIC.length) {
      const header = new Uint8Array(await file.slice(0, PROTECTED_MAGIC.length).arrayBuffer());
      if (header.length === PROTECTED_MAGIC.length &&
          PROTECTED_MAGIC.every((byte, index) => header[index] === byte)) {
        const error = new Error("Protected device migration backup (PHEVMIG2): restore inside the app and export driving logs for Web analysis.");
        error.code = "PROTECTED_BACKUP_ARCHIVE";
        throw error;
      }
    }
    const { entries, start } = await readDirectory(file);
    const data = entries.get(DATA_ENTRY);
    const complete = entries.get(COMPLETE_ENTRY);
    check(data, "Backup metadata entry is missing");
    check(complete, "Backup completion entry is missing");

    // Directory records may be reordered. Inspect the physical layout before exposing any logs.
    const ordered = [...entries.values()].sort((left, right) => left.offset - right.offset);
    check(ordered[0].offset === 0 && ordered.at(-1) === complete, "Invalid backup ZIP entry order");
    for (const [index, entry] of ordered.entries()) {
      await readLocalEntry(file, entry, ordered[index + 1]?.offset ?? start);
    }

    await consumeEntry(file, complete, () => {});
    const logDirectory = entries.get(LOG_DIRECTORY);
    if (logDirectory) await consumeEntry(file, logDirectory, () => {});
    const logs = ordered.filter(entry => LOG_ENTRY.test(entry.name)).map(entry => ({
      name: entry.name.slice(LOG_DIRECTORY.length),
      // Read through EOF to verify size and CRC for the whole log.
      stream() { return streamEntry(file, entry); },
    }));
    const metadata = await readMetadata(file, data, logs.length > 0);
    return { metadata, logs };
  }

  return { open };
})();

if (typeof module === "object" && module.exports) module.exports = DriveLogBackupZip;
else globalThis.DriveLogBackupZip = DriveLogBackupZip;
