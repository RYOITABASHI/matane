#!/usr/bin/env node
// Extract Debian ar members without requiring dpkg.  The caller can unpack the
// resulting data.tar.{xz,zst} with tar.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

const [archive, output] = process.argv.slice(2);
if (!archive || !output) {
  throw new Error('usage: extract-deb.mjs <package.deb> <output-directory>');
}

const bytes = await readFile(archive);
if (bytes.subarray(0, 8).toString('ascii') !== '!<arch>\n') {
  throw new Error(`${archive} is not a Debian ar archive`);
}
await mkdir(output, { recursive: true });
let offset = 8;
let foundData = false;
while (offset < bytes.length) {
  if (offset + 60 > bytes.length) throw new Error(`${archive} has a truncated ar header`);
  const header = bytes.subarray(offset, offset + 60);
  if (header.subarray(58, 60).toString('ascii') !== '`\n') {
    throw new Error(`${archive} has an invalid ar header at byte ${offset}`);
  }
  const name = header.subarray(0, 16).toString('ascii').trim().replace(/\/$/, '');
  const sizeText = header.subarray(48, 58).toString('ascii').trim();
  if (!/^\d+$/.test(sizeText)) throw new Error(`${archive} has an invalid size for ${name}`);
  const size = Number(sizeText);
  const start = offset + 60;
  const end = start + size;
  if (end > bytes.length) throw new Error(`${archive} has a truncated ${name}`);
  if (!name || name.includes('/') || name.includes('\\')) throw new Error(`${archive} has an unsafe member name: ${name}`);
  await writeFile(join(output, basename(name)), bytes.subarray(start, end));
  if (name.startsWith('data.tar.')) foundData = true;
  offset = end + (size & 1);
}
if (!foundData) throw new Error(`${archive} does not contain data.tar.*`);
