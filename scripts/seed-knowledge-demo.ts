/**
 * Seed LOKAL ~100 konten Pengetahuan untuk uji (PR 3, P14 SEMENTARA). HANYA database lokal/demo. JANGAN PERNAH ke produksi.
 * Idempoten (upsert per slug berawalan `seed-pengetahuan-`). TIDAK ada opsi reset/hapus: untuk membersihkan, hapus salinan demo.
 * Tanpa data pribadi: semua teks generik tentang pemilahan sampah. Bawaan dry-run.
 *
 *   pnpm seed:knowledge-demo                                  # dry-run
 *   pnpm seed:knowledge-demo -- --apply --confirm-db=<nama>   # menulis (DATABASE_URL harus berupa salinan demo/uji)
 *
 * Penjagaan: lihat scripts/lib/db-guard.ts (host lokal, identitas server, nama database harus dinyatakan lewat --confirm-db).
 */
import { PrismaClient } from '@green-community/database';
import type { KnowledgeBlock } from '@green-community/types';
import { buildSearchText, contentToPlainText, sanitizeContent } from '../src/knowledge-hub/knowledge-blocks';
import { assertLocalDatabaseUrl, verifyConnectedServer } from './lib/db-guard';

const COUNT = 100;
const TOPICS = [
  'botol plastik PET',
  'kardus dan kertas',
  'kaleng aluminium',
  'sampah organik dapur',
  'kaca dan botol kaca',
  'plastik kresek',
  'styrofoam',
  'sampah elektronik kecil',
  'minyak jelantah',
  'baterai bekas',
  'kemasan sachet',
  'besi dan logam'
];
const KINDS = ['ARTIKEL', 'PANDUAN', 'SOP', 'ARTIKEL', 'PANDUAN', 'ARTIKEL', 'SOP', 'PANDUAN', 'ARTIKEL', 'FAQ'] as const;
const WORDS =
  'pilah bersih kering kumpulkan setor timbang catat verifikasi poin komunitas posko petugas anggota bank sampah daur ulang kompos wadah label pisahkan lepas tutup cuci jemur lipat ikat pisau tajam sarung tangan aman sehat lingkungan kota bandung rumah tangga'.split(
    ' '
  );

// Pembangkit deterministik sederhana (tanpa acak sungguhan) agar hasil seed sama setiap kali.
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

function sentence(r: () => number, min = 8, max = 18): string {
  const n = min + Math.floor(r() * (max - min));
  const words = Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]);
  return words[0][0].toUpperCase() + words[0].slice(1) + ' ' + words.slice(1).join(' ') + '.';
}

function paragraph(r: () => number): string {
  return Array.from({ length: 3 + Math.floor(r() * 4) }, () => sentence(r)).join(' ');
}

function blocksFor(r: () => number, kind: string, topic: string): KnowledgeBlock[] {
  const blocks: KnowledgeBlock[] = [
    { type: 'heading', level: 2, text: `Mengenal ${topic}` },
    { type: 'paragraph', text: paragraph(r) }
  ];
  if (kind === 'PANDUAN' || kind === 'SOP') {
    blocks.push({ type: 'heading', level: 3, text: 'Langkah-langkah' });
    blocks.push({ type: 'steps', items: Array.from({ length: 4 + Math.floor(r() * 4) }, () => sentence(r, 5, 10)) });
  } else {
    blocks.push({ type: 'bullets', items: Array.from({ length: 3 + Math.floor(r() * 3) }, () => sentence(r, 5, 10)) });
  }
  blocks.push({ type: 'paragraph', text: paragraph(r) });
  if (r() > 0.5) blocks.push({ type: 'note', text: sentence(r, 8, 14) });
  if (r() > 0.7) blocks.push({ type: 'link', url: 'https://example.org/panduan-pemilahan', label: 'Bacaan lanjutan' });
  return blocks;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const confirmDb = process.argv.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);
  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== target.db) throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);

    const refs = await prisma.wasteCatalogItem.findMany({ where: { komunitasId: null }, select: { sku: true, name: true }, orderBy: { sku: 'asc' } });
    const nameByCode = new Map(refs.map((x) => [x.sku, x.name]));
    const komunitas = await prisma.komunitas.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    console.log(`Kode katalog acuan tersedia: ${refs.length}; komunitas untuk konten milik komunitas: ${komunitas ? 'ada' : 'tidak ada'}`);

    const summary = { total: 0, byStatus: new Map<string, number>(), byKind: new Map<string, number>(), byVisibility: new Map<string, number>() };
    for (let i = 1; i <= COUNT; i++) {
      const r = rng(i * 7919);
      const kind = KINDS[i % KINDS.length];
      const topic = TOPICS[i % TOPICS.length];
      // ~70% TAYANG, 15% DRAFT, 15% ARSIP; ~60% PUBLIK; ~10% milik komunitas.
      const status = (i % 20 < 14 ? 'TAYANG' : i % 20 < 17 ? 'DRAFT' : 'ARSIP') as 'TAYANG' | 'DRAFT' | 'ARSIP';
      const visibility = (i % 5 < 3 ? 'PUBLIK' : 'KHUSUS_ANGGOTA') as 'PUBLIK' | 'KHUSUS_ANGGOTA';
      const ownKomunitas = komunitas && i % 10 === 0 ? komunitas.id : null;
      const title = kind === 'FAQ' ? `Bagaimana cara menangani ${topic}? (${i})` : `${kind === 'SOP' ? 'SOP' : kind === 'PANDUAN' ? 'Panduan' : 'Artikel'}: ${topic} (${i})`;
      const content = sanitizeContent({ v: 1, blocks: blocksFor(r, kind, topic) }, { isOwnImageUrl: () => false });
      const codes = kind === 'PANDUAN' && refs.length > 0 ? [refs[i % refs.length].sku, refs[(i * 3) % refs.length].sku].filter((c, n, a) => a.indexOf(c) === n) : [];
      const tags = [topic.split(' ')[0], kind.toLowerCase(), i % 2 === 0 ? 'pemilahan' : 'daur-ulang'];
      const slug = `seed-pengetahuan-${String(i).padStart(3, '0')}`;
      const data = {
        title,
        body: contentToPlainText(content),
        summary: sentence(r, 10, 16),
        kind,
        visibility,
        status,
        isPublished: status === 'TAYANG',
        publishedAt: status === 'TAYANG' ? new Date() : null,
        komunitasId: ownKomunitas,
        content: content as unknown as object,
        searchText: buildSearchText({ title, summary: null, content, tags, codeNames: codes.map((c) => nameByCode.get(c) ?? c) }),
        tags,
        sortOrder: kind === 'FAQ' ? 100 + i : 0
      };
      summary.total += 1;
      for (const [map, key] of [
        [summary.byStatus, status],
        [summary.byKind, kind],
        [summary.byVisibility, visibility]
      ] as const) {
        map.set(key, (map.get(key) ?? 0) + 1);
      }
      if (!apply) continue;
      await prisma.knowledgeArticle.upsert({
        where: { slug },
        update: {},
        create: { slug, ...data, wasteCodes: { create: codes.map((code) => ({ code })) } }
      });
    }
    const fmt = (m: Map<string, number>) => [...m].map(([k, v]) => `${k}=${v}`).join(', ');
    console.log(`Rencana: ${summary.total} konten. Status: ${fmt(summary.byStatus)}. Jenis: ${fmt(summary.byKind)}. Visibilitas: ${fmt(summary.byVisibility)}.`);
    console.log(apply ? 'APPLY selesai (upsert per slug; baris yang sudah ada tidak diubah).' : 'DRY-RUN selesai: tidak ada yang ditulis.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
