#!/usr/bin/env node
// Minimal ELF64 little-endian DT_NEEDED/DT_SONAME reader.  Termux packages are
// aarch64 ELF files and Windows builders do not have readelf.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const text = (bytes, start) => {
  const end = bytes.indexOf(0, start);
  if (start < 0 || end < 0) throw new Error('dynamic string is outside .dynstr');
  return bytes.subarray(start, end).toString('utf8');
};

export const inspectElf = async (file) => {
  const bytes = await readFile(file);
  if (bytes.length < 64 || bytes.subarray(0, 4).toString('binary') !== '\u007fELF') {
    throw new Error(`${file}: not an ELF file`);
  }
  if (bytes[4] !== 2 || bytes[5] !== 1) throw new Error(`${file}: expected ELF64 little-endian`);
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const phnum = bytes.readUInt16LE(56);
  const headers = [];
  for (let index = 0; index < phnum; index += 1) {
    const offset = phoff + index * phentsize;
    if (offset + 56 > bytes.length) throw new Error(`${file}: truncated program header`);
    headers.push({
      type: bytes.readUInt32LE(offset),
      offset: Number(bytes.readBigUInt64LE(offset + 8)),
      vaddr: bytes.readBigUInt64LE(offset + 16),
      filesz: Number(bytes.readBigUInt64LE(offset + 32)),
    });
  }
  const dynamic = headers.find((header) => header.type === 2);
  if (!dynamic) return { file, soname: null, needed: [] };
  let stringAddress = null;
  let stringSize = null;
  const values = [];
  for (let offset = dynamic.offset; offset < dynamic.offset + dynamic.filesz; offset += 16) {
    const tag = bytes.readBigInt64LE(offset);
    const value = bytes.readBigUInt64LE(offset + 8);
    if (tag === 0n) break;
    if (tag === 5n) stringAddress = value;
    if (tag === 10n) stringSize = Number(value);
    if (tag === 1n || tag === 14n) values.push({ tag, value: Number(value) });
  }
  if (stringAddress === null || stringSize === null) throw new Error(`${file}: no dynamic string table`);
  const load = headers.find((header) => header.type === 1 && stringAddress >= header.vaddr &&
    stringAddress < header.vaddr + BigInt(header.filesz));
  if (!load) throw new Error(`${file}: cannot map .dynstr`);
  const strings = bytes.subarray(load.offset + Number(stringAddress - load.vaddr),
    load.offset + Number(stringAddress - load.vaddr) + stringSize);
  const soname = values.find((entry) => entry.tag === 14n);
  return {
    file,
    soname: soname ? text(strings, soname.value) : null,
    needed: values.filter((entry) => entry.tag === 1n).map((entry) => text(strings, entry.value)),
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error('usage: elf-dynamic.mjs <ELF> [...]');
  const results = [];
  for (const file of files) {
    results.push(await inspectElf(file));
  }
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}
