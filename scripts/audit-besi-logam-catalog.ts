/**
 * Skrip dry-run audit katalog Besi vs Logam (Keputusan tim No. 60 & 67).
 * Bawaan READ-ONLY (dry-run): hanya melaporkan item katalog berkategori LOGAM yang namanya
 * mengandung kata "besi" atau "baja" agar tim dapat meninjau sebelum mengubah data lama.
 *
 * Cara pakai (ke salinan/database uji, JANGAN langsung ke produksi tanpa pg_dump):
 *   pnpm exec tsx scripts/audit-besi-logam-catalog.ts
 */
import { PrismaClient } from '@green-community/database';

async function main() {
  const prisma = new PrismaClient();
  try {
    const candidates = await prisma.wasteCatalogItem.findMany({
      where: {
        category: 'LOGAM',
        OR: [
          { name: { contains: 'besi', mode: 'insensitive' } },
          { name: { contains: 'baja', mode: 'insensitive' } }
        ]
      },
      select: { id: true, komunitasId: true, sku: true, name: true, category: true, status: true },
      orderBy: [{ komunitasId: 'asc' }, { sku: 'asc' }]
    });

    console.log(`[DRY-RUN] Ditemukan ${candidates.length} item katalog kategori LOGAM yang bernama besi/baja:`);
    for (const c of candidates) {
      const scope = c.komunitasId ? `komunitas=${c.komunitasId}` : 'acuan-platform';
      console.log(`  - ${c.sku} | ${c.name} | ${c.status} | ${scope}`);
    }
    console.log('[DRY-RUN] Tidak ada data yang diubah.');
  } finally {
    await prisma.$disconnect();
  }
}

void main();
