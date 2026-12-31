import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import yauzl from 'yauzl';

export class ImportError extends Error {}
/** The file is fine, but there's no Playwright report in it. */
export class NoReportError extends ImportError {}

export const MAX_ENTRIES = 200_000;
export const MAX_EXPANDED_BYTES = 8 * 1024 ** 3;

export type Entry = yauzl.Entry;

/** An open zip, read entry by entry from disk so large reports never sit in memory. */
export class Archive {
  private zip: yauzl.ZipFile;
  readonly entries: Entry[];
  readonly label: string;

  private constructor(zip: yauzl.ZipFile, entries: Entry[], label: string) {
    this.zip = zip;
    this.entries = entries;
    this.label = label;
  }

  static open(path: string, label: string): Promise<Archive> {
    return new Promise((resolve, reject) => {
      const bad = (reason: string) => new ImportError(`${label} can’t be read as a zip: ${reason}`);
      // yauzl rejects absolute paths and ".." in entry names for us.
      yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, zip) => {
        if (err || !zip) return reject(bad(err?.message ?? 'unknown error'));
        const entries: Entry[] = [];
        let expanded = 0;
        const fail = (e: Error) => { zip.close(); reject(e); };
        zip.on('error', (e: Error) => fail(bad(e.message)));
        zip.on('end', () => resolve(new Archive(zip, entries, label)));
        zip.on('entry', (entry: Entry) => {
          expanded += entry.uncompressedSize;
          if (entries.length >= MAX_ENTRIES || expanded > MAX_EXPANDED_BYTES) {
            return fail(new ImportError(`${label} is too large once unzipped (limit: 8 GB or ${MAX_ENTRIES.toLocaleString('en')} files).`));
          }
          if (!entry.fileName.endsWith('/')) entries.push(entry);
          zip.readEntry();
        });
        zip.readEntry();
      });
    });
  }

  private stream(entry: Entry) {
    return new Promise<NodeJS.ReadableStream>((resolve, reject) => {
      this.zip.openReadStream(entry, (err, stream) => (err || !stream ? reject(new ImportError(`${this.label}: couldn’t read ${entry.fileName} (${err?.message})`)) : resolve(stream)));
    });
  }

  async read(entry: Entry, limit = 1024 ** 3): Promise<Buffer> {
    if (entry.uncompressedSize > limit) throw new ImportError(`${this.label}: ${entry.fileName} is too large to read.`);
    const chunks: Buffer[] = [];
    for await (const chunk of await this.stream(entry)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  async head(entry: Entry, bytes: number): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of await this.stream(entry)) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= bytes) break;
    }
    return Buffer.concat(chunks).subarray(0, bytes).toString('utf8');
  }

  async extract(entry: Entry, to: string) {
    await pipeline(await this.stream(entry), createWriteStream(to));
  }

  close() { this.zip.close(); }
}

export async function sniff(path: string): Promise<'zip' | 'json' | 'html' | 'unknown'> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(512), 0, 512, 0);
    const start = buffer.subarray(0, bytesRead);
    if (start[0] === 0x50 && start[1] === 0x4b) return 'zip';
    const text = start.toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (text.startsWith('{')) return 'json';
    if (text.startsWith('<')) return 'html';
    return 'unknown';
  } finally {
    await file.close();
  }
}

export function byteLimit(max: number, message: string) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (size > max) done(new ImportError(message));
      else done(null, chunk);
    },
  });
}
