#!/usr/bin/env node
/**
 * Keputusan tim No. 89: pastikan packages/types/src identik antara BE dan FE.
 * 1. Memeriksa hash SHA-256 kanonik (LF-normalized) seluruh file .ts di packages/types/src
 *    terhadap packages/types/TYPES_SYNC.sha256.
 * 2. Bila repo pasangan tersedia di folder induk (atau via env PARTNER_TYPES_DIR), juga
 *    membandingkan langsung isi berkas packages/types/src antara BE dan FE.
 *
 * Pemakaian:
 *   node scripts/check-types-sync.mjs           # verifikasi (dipakai CI)
 *   node scripts/check-types-sync.mjs --update  # perbarui TYPES_SYNC.sha256 setelah menyelaraskan BE & FE
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const typesSrcDir = join(rootDir, 'packages', 'types', 'src');
const manifestPath = join(rootDir, 'packages', 'types', 'TYPES_SYNC.sha256');

function listTsFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full, rel));
    else if (entry.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

function readNormalized(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function buildManifest(dir) {
  return listTsFiles(dir)
    .map((rel) => {
      const hash = createHash('sha256').update(readNormalized(join(dir, rel)), 'utf8').digest('hex');
      return `${hash}  ${rel}`;
    })
    .join('\n') + '\n';
}

const current = buildManifest(typesSrcDir);

if (process.argv.includes('--update')) {
  writeFileSync(manifestPath, current, 'utf8');
  console.log(`Updated ${manifestPath}`);
  process.exit(0);
}

if (!existsSync(manifestPath)) {
  console.error(`Gagal: ${manifestPath} tidak ditemukan. Jalankan node scripts/check-types-sync.mjs --update setelah menyelaraskan BE & FE.`);
  process.exit(1);
}

const expected = readNormalized(manifestPath);
if (current !== expected) {
  console.error('Gagal: packages/types/src berubah tanpa memperbarui packages/types/TYPES_SYNC.sha256!');
  console.error('Selaraskan packages/types/src di BE dan FE terlebih dahulu, lalu jalankan: node scripts/check-types-sync.mjs --update');
  process.exit(1);
}

const repoName = basename(rootDir);
const siblingName = repoName.endsWith('-be')
  ? repoName.replace(/-be$/, '-fe')
  : repoName.endsWith('-fe')
    ? repoName.replace(/-fe$/, '-be')
    : null;
const partnerDir = process.env.PARTNER_TYPES_DIR || (siblingName ? join(rootDir, '..', siblingName, 'packages', 'types', 'src') : null);

if (partnerDir && existsSync(partnerDir)) {
  const partnerManifest = buildManifest(partnerDir);
  if (partnerManifest !== current) {
    console.error(`Gagal: packages/types/src berbeda dengan repo pasangan (${partnerDir})!`);
    console.error('--- Lokal ---\n' + current);
    console.error('--- Pasangan ---\n' + partnerManifest);
    process.exit(1);
  }
  console.log(`OK: packages/types/src sinkron dengan manifest dan repo pasangan (${partnerDir}).`);
} else {
  console.log('OK: packages/types/src sinkron dengan TYPES_SYNC.sha256.');
}
