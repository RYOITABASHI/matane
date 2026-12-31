#!/usr/bin/env node
// Build an Android-loadable CPython runtime from the actual Termux ELF graph.
import { cp, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { inspectElf } from './elf-dynamic.mjs';

const [prefix, libraryOutput, assetOutput] = process.argv.slice(2);
if (!prefix || !libraryOutput || !assetOutput) {
  throw new Error('usage: bundle-python-runtime.mjs <termux-prefix> <jniLibs> <assets/council-python>');
}

// Android provides these unversioned bionic libraries.  libz is deliberately
// absent: Termux requests libz.so.1, while Android exports libz.so.
const ANDROID_SYSTEM_LIBRARIES = new Set(['libc.so', 'libdl.so', 'liblog.so', 'libm.so']);

const walkFiles = async (directory) => {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    const info = await stat(file); // follows Termux's SONAME symlinks
    if (info.isDirectory()) found.push(...await walkFiles(file));
    else if (info.isFile()) found.push(file);
  }
  return found;
};

const lib = join(prefix, 'lib');
const python = join(prefix, 'bin', 'python3.14');
const dynload = join(lib, 'python3.14', 'lib-dynload');
const testExtension = /^(?:_ctypes_test|_test(?:buffer|capi|clinic(?:_limited)?|importmultiple|internalcapi|limitedcapi|multiphase|singlephase)|_xxtestfuzz|xxlimited(?:_35)?|xxsubtype)\./;
const discoveredModules = (await walkFiles(dynload)).filter((file) => file.endsWith('.so')).sort();
const modules = discoveredModules.filter((file) => !testExtension.test(basename(file)));
if ((await stat(python)).size === 0 || modules.length === 0) {
  throw new Error(`Python package inventory is incomplete: interpreter=${python}, lib-dynload modules=${modules.length}`);
}

const candidates = new Map();
const addCandidate = (name, file) => {
  if (!candidates.has(name)) candidates.set(name, file);
};
for (const file of (await walkFiles(lib)).filter((file) => file.includes('/lib') || file.includes('\\lib'))) {
  try {
    const elf = await inspectElf(file);
    addCandidate(basename(file), file);
    if (elf.soname) addCandidate(elf.soname, file);
  } catch (error) {
    if (!String(error.message).includes('not an ELF file')) throw error;
  }
}

// Codex runs shell commands through bash and Android ships none. A glibc
// bash-static dies with SIGSYS under the app seccomp filter (verified on
// device), so the bundle carries Termux's bionic bash; its libraries join the
// same linker directory as Python's.
const bash = join(prefix, 'bin', 'bash');
if ((await stat(bash)).size === 0) throw new Error(`Termux bash is missing: ${bash}`);

const roots = [python, bash, ...modules];
const queue = [...roots];
const visited = new Set();
const runtimeLibraries = new Map();
while (queue.length > 0) {
  const file = queue.shift();
  if (visited.has(file)) continue;
  visited.add(file);
  const elf = await inspectElf(file);
  for (const needed of elf.needed) {
    if (ANDROID_SYSTEM_LIBRARIES.has(needed)) continue;
    const dependency = candidates.get(needed);
    if (!dependency) {
      const available = [...candidates.keys()].sort().join(', ');
      throw new Error(`Missing DT_NEEDED dependency ${needed} required by ${relative(prefix, file)}. Available Termux libraries: ${available}`);
    }
    runtimeLibraries.set(needed, dependency);
    queue.push(dependency);
  }
}

await mkdir(libraryOutput, { recursive: true });
await mkdir(assetOutput, { recursive: true });
await cp(python, join(libraryOutput, 'libcouncil_py_python3.so'), { force: true });
await cp(bash, join(libraryOutput, 'libcouncil_py_bash.so'), { force: true });
for (const module of modules) {
  await cp(module, join(libraryOutput, `libcouncil_py_dynload_${basename(module)}`), { force: true });
}
for (const [soname, file] of [...runtimeLibraries].sort(([left], [right]) => left.localeCompare(right))) {
  await cp(file, join(libraryOutput, `libcouncil_py_${soname.replace(/^lib/, '')}.so`), { force: true });
}
await writeFile(join(assetOutput, 'dynload.txt'), `${modules.map((file) => basename(file)).join('\n')}\n`);
await writeFile(join(assetOutput, 'runtime-libs.txt'), `${[...runtimeLibraries.keys()].sort().join('\n')}\n`);

console.log(`interpreter: ${relative(prefix, python)}`);
console.log(`lib-dynload modules (${modules.length}/${discoveredModules.length}; test extensions omitted): ${modules.map((file) => basename(file)).join(', ')}`);
console.log(`runtime DT_NEEDED closure (${runtimeLibraries.size}):`);
for (const [soname, file] of [...runtimeLibraries].sort(([left], [right]) => left.localeCompare(right))) {
  console.log(`  ${soname} <- ${relative(prefix, file)}`);
}
