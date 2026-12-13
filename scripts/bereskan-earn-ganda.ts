/**
 * Keputusan tim No. 14: Bereskan poin EARN ganda (lebih dari satu EARN per setoran)
 * dan poin EARN yang telanjur tercatat pada setoran yang belum/tidak VERIFIED.
 *
 * SKRIP MANUAL: tidak dipanggil dari migrasi, build, atau deploy.
 * Untuk setiap pelanggaran saat `--apply`:
 * 1. Mengubah baris EARN berlebih (atau EARN pada setoran non-VERIFIED) menjadi
 *    `type = 'ADJUST', transactionId = null` agar indeks unik No. 38 dapat dipasang
 *    dan `lifetimePoints` tidak lagi menghitung poin berlebih.
 * 2. Menulis baris `ADJUST` negatif lewat `PointsWalletService.adjustPoints(..., tx)`
 *    di dalam `$transaction` yang sama agar `balanceAfter` tetap konsisten.
 * 3. Mencatat jejak ke `AuditLog` (`POINTS_DUPLICATE_EARN_CLEANED`).
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm exec tsx scripts/bereskan-earn-ganda.ts                              # dry-run (bawaan)
 *   pnpm exec tsx scripts/bereskan-earn-ganda.ts --apply --confirm-db=<nama>  # menulis
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@green-community/database';
import { cleanDuplicateEarn } from '../src/points-wallet/clean-duplicate-earn';
import { PointsWalletService } from '../src/points-wallet/points-wallet.service';
import type { PrismaService } from '../src/prisma/prisma.service';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REDIRECTING_PARAMS = ['host', 'hostaddr', 'service'];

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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmDb = args.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);

  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  const pointsWallet = new PointsWalletService(prisma as unknown as PrismaService);

  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== target.db) {
      throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);
    }

    const res = await cleanDuplicateEarn(prisma, pointsWallet, apply);
    console.log(
      `Ringkasan: transaksi EARN ganda=${res.duplicateTransactions}, transaksi EARN non-VERIFIED=${res.nonVerifiedTransactions}, baris dibersihkan=${res.entriesCleaned}, total koreksi=-${res.pointsAdjusted} poin.`
    );
    if (!apply) {
      console.log('Dry-run selesai. Tidak ada data yang diubah.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
