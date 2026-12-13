/**
 * Keputusan tim No. 5: isi harga dummy wajar pada barang katalog yang belum punya harga
 * (`currentPrice IS NULL` atau `status = 'PENDING'`, kecuali `ARCHIVED`).
 *
 * SKRIP MANUAL: tidak dipanggil dari migrasi, build, atau deploy.
 * Saat `--apply`, setiap pembaruan menulis baris riwayat `WasteCatalogPriceHistory`
 * (menyimpan harga lama `null`) dan mengubah `currentPrice` serta `status = 'ACTIVE'`
 * dalam satu `$transaction` per item.
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm exec tsx scripts/isi-harga-dummy-katalog.ts                              # dry-run (bawaan)
 *   pnpm exec tsx scripts/isi-harga-dummy-katalog.ts --apply --confirm-db=<nama>  # menulis ke DB lokal
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient, WasteCatalogCategory } from '@green-community/database';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REDIRECTING_PARAMS = ['host', 'hostaddr', 'service'];

const DEFAULT_DUMMY_PRICE_BY_CATEGORY: Record<WasteCatalogCategory, { KG: number; PCS: number }> = {
  PLASTIK: { KG: 3000, PCS: 500 },
  KERTAS: { KG: 2500, PCS: 500 },
  KACA: { KG: 1500, PCS: 500 },
  BESI: { KG: 5000, PCS: 1000 },
  LOGAM: { KG: 6000, PCS: 1000 },
  SENG_KAWAT: { KG: 4000, PCS: 1000 },
  ELEKTRONIK: { KG: 4000, PCS: 2000 },
  ORGANIK: { KG: 1000, PCS: 500 },
  LAIN: { KG: 2000, PCS: 500 }
};

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const candidate of [join(__dirname, '..', '.env'), join(__dirname, '..', 'packages', 'database', '.env')]) {
    if (!existsSync(candidate)) continue;
    const match = readFileSync(candidate, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL tidak ditemukan');
}

function isLoopbackOrPrivate(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function assertLocalDatabaseUrl(): { raw: string; url: URL } {
  if (process.env.NODE_ENV === 'production') throw new Error('Ditolak: NODE_ENV=production.');
  const raw = resolveDatabaseUrl();
  const url = new URL(raw);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new Error(`Ditolak: host database "${url.hostname}" bukan localhost.`);
  for (const key of REDIRECTING_PARAMS) {
    if (url.searchParams.has(key)) throw new Error(`Ditolak: URL database memuat parameter "${key}".`);
  }
  return { raw, url };
}

async function verifyConnectedServer(prisma: PrismaClient, url: URL): Promise<{ summary: string; db: string }> {
  const rows = await prisma.$queryRaw<{ db: string; addr: string | null; port: string }[]>`
    select current_database() as db, host(inet_server_addr()) as addr, current_setting('port') as port
  `;
  const { db, addr, port } = rows[0];
  const expectedDb = decodeURIComponent(url.pathname.replace('/', ''));
  const expectedPort = url.port || '5432';
  if (db !== expectedDb) throw new Error(`Ditolak: server melaporkan database "${db}", URL menyebut "${expectedDb}".`);
  if (port !== expectedPort) throw new Error(`Ditolak: port server (${port}) berbeda dari URL (${expectedPort}).`);
  if (addr !== null && !isLoopbackOrPrivate(addr)) throw new Error(`Ditolak: server melaporkan alamat publik ${addr}.`);
  return { summary: `${url.hostname}:${expectedPort}/${db}`, db };
}

function dummyPriceFor(category: WasteCatalogCategory, uom: string): number {
  const table = DEFAULT_DUMMY_PRICE_BY_CATEGORY[category] ?? { KG: 2000, PCS: 500 };
  return uom.toUpperCase() === 'PCS' ? table.PCS : table.KG;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmDb = args.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);

  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== target.db) {
      throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);
    }

    const targets = await prisma.wasteCatalogItem.findMany({
      where: {
        status: { not: 'ARCHIVED' },
        OR: [{ currentPrice: null }, { status: 'PENDING' }]
      },
      include: { komunitas: { select: { name: true } } },
      orderBy: [{ komunitasId: 'asc' }, { category: 'asc' }, { sku: 'asc' }]
    });

    console.log(`Item katalog tanpa harga / PENDING ditemukan: ${targets.length}`);
    for (const item of targets) {
      const price = item.currentPrice !== null && Number(item.currentPrice) > 0 ? Number(item.currentPrice) : dummyPriceFor(item.category, item.uom);
      const scope = item.komunitas?.name ?? 'Katalog Acuan Platform';
      console.log(`  - [${scope}] ${item.sku} (${item.name}, ${item.category}/${item.uom}): ${item.currentPrice ?? 'null'} -> Rp ${price}`);
    }

    if (!apply) {
      console.log('Dry-run selesai. Tidak ada data yang diubah.');
      return;
    }

    let updated = 0;
    for (const item of targets) {
      const price = item.currentPrice !== null && Number(item.currentPrice) > 0 ? Number(item.currentPrice) : dummyPriceFor(item.category, item.uom);
      await prisma.$transaction(async (tx) => {
        if (item.currentPrice === null || Number(item.currentPrice) !== price) {
          await tx.wasteCatalogPriceHistory.create({
            data: {
              itemId: item.id,
              price: item.currentPrice,
              effectiveDate: new Date(),
              changedById: null
            }
          });
        }
        await tx.wasteCatalogItem.update({
          where: { id: item.id },
          data: {
            currentPrice: price,
            status: 'ACTIVE'
          }
        });
      });
      updated += 1;
    }

    console.log(`Selesai: ${updated} item katalog diperbarui dengan harga dummy dan status ACTIVE.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
