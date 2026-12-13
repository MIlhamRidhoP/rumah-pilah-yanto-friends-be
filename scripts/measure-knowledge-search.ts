/**
 * Mengukur waktu pencarian Pengetahuan (ER-4.1: di bawah 2 detik pada ~100 konten). BACA SAJA, hanya database lokal/demo.
 *   DATABASE_URL=<salinan demo> pnpm measure:knowledge-search
 */
import { PrismaClient } from '@green-community/database';
import { MediaService } from '../src/media/media.service';
import { KnowledgeHubService } from '../src/knowledge-hub/knowledge-hub.service';
import { WasteCatalogService } from '../src/waste-catalog/waste-catalog.service';
import { assertLocalDatabaseUrl, verifyConnectedServer } from './lib/db-guard';

async function main(): Promise<void> {
  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    console.log(`Database tujuan: ${(await verifyConnectedServer(prisma, url)).summary}`);
    const total = await prisma.knowledgeArticle.count();
    console.log(`Jumlah konten: ${total}`);
    const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, { get: () => undefined });
    const service = new KnowledgeHubService(prisma as never, media, new WasteCatalogService(prisma as never));
    const queries = ['plastik', 'cuci botol', 'pilah bersih kering', 'baterai bekas', 'zzzzzz', 'kompos wadah label'];
    let worst = 0;
    for (const q of queries) {
      const times: number[] = [];
      let hits = 0;
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        const r = await service.publicList({ q, pageSize: 20 });
        times.push(performance.now() - t0);
        hits = r.total;
      }
      times.sort((a, b) => a - b);
      const p50 = times[Math.floor(times.length * 0.5)];
      const p95 = times[Math.floor(times.length * 0.95)];
      worst = Math.max(worst, times[times.length - 1]);
      console.log(`  "${q}": ${hits} hasil, p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, maks ${times[times.length - 1].toFixed(1)} ms`);
    }
    console.log(`Terburuk: ${worst.toFixed(1)} ms (target < 2000 ms): ${worst < 2000 ? 'LULUS' : 'GAGAL'}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
