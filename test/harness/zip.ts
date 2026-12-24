import { crc32, deflateRawSync } from "node:zlib";

export interface ZipOptions {
  /** Every file in the 64-bit form, which archives over 4 GB have. */
  zip64?: boolean;
  /** Files packed without compression. */
  stored?: boolean;
  comment?: string;
}

/** A ZIP archive with these files. Values that aren't text become JSON. */
export function makeZip(files: Readonly<Record<string, unknown>>, options: ZipOptions = {}): Buffer {
  const { zip64 = false, stored = false, comment = "" } = options;
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const packed = stored ? data : deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x800, 2);
    fields.writeUInt16LE(stored ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(nameBytes.length, 22);
    parts.push(Buffer.from("PK\x03\x04", "latin1"), fields, nameBytes, packed);

    const extra = Buffer.alloc(zip64 ? 28 : 0);
    const entry = Buffer.alloc(42);
    entry.writeUInt16LE(20, 0);
    fields.copy(entry, 2);
    if (zip64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(data.length), 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
      entry.writeUInt32LE(0xffffffff, 16);
      entry.writeUInt32LE(0xffffffff, 20);
    }
    entry.writeUInt16LE(extra.length, 26);
    entry.writeUInt32LE(zip64 ? 0xffffffff : offset, 38);
    directory.push(Buffer.from("PK\x01\x02", "latin1"), entry, nameBytes, extra);
    offset += 30 + nameBytes.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const count = Object.keys(files).length;
  const end = Buffer.alloc(18);
  end.writeUInt16LE(count, 4);
  end.writeUInt16LE(count, 6);
  end.writeUInt32LE(zip64 ? 0xffffffff : list.length, 8);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 12);
  end.writeUInt16LE(comment.length, 16);
  const end64 = Buffer.alloc(zip64 ? 76 : 0);
  if (zip64) {
    end64.write("PK\x06\x06", 0, "latin1");
    end64.writeBigUInt64LE(44n, 4);
    end64.writeBigUInt64LE(BigInt(count), 24);
    end64.writeBigUInt64LE(BigInt(count), 32);
    end64.writeBigUInt64LE(BigInt(list.length), 40);
    end64.writeBigUInt64LE(BigInt(offset), 48);
    end64.write("PK\x06\x07", 56, "latin1");
    end64.writeBigUInt64LE(BigInt(offset + list.length), 64);
    end64.writeUInt32LE(1, 72);
  }
  return Buffer.concat([...parts, list, end64, Buffer.from("PK\x05\x06", "latin1"), end, Buffer.from(comment)]);
}
