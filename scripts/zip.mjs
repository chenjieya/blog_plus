import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
});

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

/** Small UTF-8 ZIP writer using only Node; no OS-specific archiver required. */
export async function zipDirectory(directory, destination) {
    const entries = [];
    async function visit(folder) {
        for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(folder, entry.name);
            if (entry.isDirectory()) await visit(file);
            else if (entry.isFile()) entries.push(file);
        }
    }
    await visit(directory);
    const chunks = [], central = [];
    let offset = 0, centralLength = 0;
    for (const file of entries) {
        const name = Buffer.from(path.relative(directory, file).split(path.sep).join('/'));
        const bytes = await readFile(file), compressed = deflateRawSync(bytes);
        const crc = crc32(bytes), header = Buffer.alloc(30), record = Buffer.alloc(46);
        header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
        header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12); header.writeUInt32LE(crc, 14);
        header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(name.length, 26);
        record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
        record.writeUInt16LE(0x800, 8); record.writeUInt16LE(8, 10); record.writeUInt16LE(33, 14);
        record.writeUInt32LE(crc, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(bytes.length, 24);
        record.writeUInt16LE(name.length, 28); record.writeUInt32LE(offset, 42);
        chunks.push(header, name, compressed); central.push(record, name);
        offset += header.length + name.length + compressed.length;
        centralLength += record.length + name.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralLength, 12); end.writeUInt32LE(offset, 16);
    await writeFile(destination, Buffer.concat([...chunks, ...central, end]));
}
