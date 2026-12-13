/**
 * Backfill SETORAN ledger rupiah (PR 2, Task 10). SKRIP MANUAL: tidak dipanggil dari migrasi, build, atau deploy.
 *
 * Untuk tiap keanggotaan ANGGOTA aktif yang punya setoran VERIFIED tanpa baris SETORAN, menulis satu SETORAN per setoran senilai
 * `totalValue` TERSIMPAN (dibulatkan ke rupiah penuh, K7; tidak dihitung ulang dari katalog karena harga saat verifikasi lama tidak
 * diketahui), diurutkan menurut tanggal (weighedAt ?? createdAt) MENAIK, lalu createdAt, lalu id, sehingga `seq` kronologis.
 * Satu $transaction per keanggotaan dengan advisory lock yang sama dengan SavingsService. Aman diulang: yang sudah punya SETORAN dilewati
 * (dan indeks unik parsial `savings_one_setoran_per_tx` menjadi lapis kedua).
 *
 * TIDAK menulis PENARIKAN dari cashPaidAmount dalam bentuk apa pun. TIDAK ada opsi reset atau truncate.
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm backfill:savings-setoran                                  # dry-run (bawaan, tidak menulis apa pun)
 *   pnpm backfill:savings-setoran -- --apply --confirm-db=<nama>   # menulis; nama database harus sama dengan database tujuan
 *
 * Penjagaan (semua harus lolos SEBELUM ada yang dibaca atau ditulis): NODE_ENV bukan production; host URL localhost/127.0.0.1/::1;
 * tanpa parameter host/hostaddr/service pada URL; setelah terhubung, nama database, port, dan alamat server harus cocok dengan URL dan
 * alamatnya tidak boleh publik. Batas: tidak ada program yang bisa mendeteksi SEMUA tunnel; periksa baris "Database tujuan".
 * Skrip ini menolak host non-lokal; cara menjalankannya di produksi harus diputuskan pemilik (tidak ada bendera untuk melonggarkannya).
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@green-community/database';
import { SAVINGS_LOCK_PREFIX, nextBalance } from '../src/savings/savings-chain';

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
    if (url.searchParams.has(key)) throw new Error(`Ditolak: URL database memuat parameter "${key}" yang bisa mengalihkan koneksi.`);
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
  if (port !== expectedPort) throw new Error(`Ditolak: port server (${port}) berbeda dari URL (${expectedPort}); ciri tunnel/port-forward.`);
  if (addr !== null && !isLoopbackOrPrivate(addr)) throw new Error(`Ditolak: server melaporkan alamat publik ${addr}.`);
  return { summary: `${url.hostname}:${expectedPort}/${db} (server ${addr ?? 'socket lokal'}, port ${port})`, db };
}

interface Planned {
  transactionId: string;
  occurredAt: Date;
  createdAt: Date;
  amount: number;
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
      throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db} (nama database tujuan dinyatakan eksplisit).`);
    }

    // Setoran VERIFIED beranggota yang BELUM punya SETORAN di ledger.
    const verified = await prisma.wasteTransaction.findMany({
      where: { status: 'VERIFIED', anggotaMembershipId: { not: null } },
      select: { id: true, anggotaMembershipId: true, totalValue: true, weighedAt: true, createdAt: true }
    });
    const existing = await prisma.savingsLedgerEntry.findMany({
      where: { type: 'SETORAN', sourceTransactionId: { in: verified.map((v) => v.id) } },
      select: { sourceTransactionId: true }
    });
    const have = new Set(existing.map((e) => e.sourceTransactionId));
    const memberships = await prisma.komunitasMembership.findMany({
      where: { id: { in: [...new Set(verified.map((v) => v.anggotaMembershipId as string))] } },
      select: { id: true, role: true, status: true }
    });
    const eligible = new Set(memberships.filter((m) => m.role === 'ANGGOTA' && m.status === 'ACTIVE').map((m) => m.id));

    const byMembership = new Map<string, Planned[]>();
    let skippedIneligible = 0;
    let skippedZero = 0;
    for (const v of verified) {
      if (have.has(v.id)) continue;
      const membershipId = v.anggotaMembershipId as string;
      if (!eligible.has(membershipId)) {
        skippedIneligible += 1;
        continue;
      }
      const amount = Math.round(Number(v.totalValue));
      if (amount <= 0) {
        skippedZero += 1;
        continue;
      }
      const list = byMembership.get(membershipId) ?? [];
      list.push({ transactionId: v.id, occurredAt: v.weighedAt ?? v.createdAt, createdAt: v.createdAt, amount });
      byMembership.set(membershipId, list);
    }
    for (const list of byMembership.values()) {
      list.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime() || a.transactionId.localeCompare(b.transactionId));
    }

    let rows = 0;
    let total = 0;
    console.log('\nRencana (per keanggotaan, terurut tanggal menaik):');
    for (const [membershipId, list] of byMembership) {
      const sum = list.reduce((s, p) => s + p.amount, 0);
      rows += list.length;
      total += sum;
      console.log(`  ${membershipId}: ${list.length} baris SETORAN, total Rp ${sum}, ${list[0].occurredAt.toISOString()} .. ${list[list.length - 1].occurredAt.toISOString()}`);
    }
    console.log(`\nRingkasan: ${byMembership.size} keanggotaan, ${rows} baris SETORAN, total Rp ${total}`);
    console.log(`PENARIKAN ditulis: 0 (skrip ini tidak pernah menulis PENARIKAN)`);
    console.log(`Dilewati: ${skippedIneligible} setoran pada keanggotaan bukan ANGGOTA/ACTIVE, ${skippedZero} setoran bernilai 0, ${have.size} sudah punya SETORAN`);

    if (!apply) {
      console.log('\nDRY-RUN selesai: tidak ada yang ditulis. Gunakan --apply --confirm-db=<nama> hanya atas konfirmasi pemilik.');
      return;
    }

    let written = 0;
    for (const [membershipId, list] of byMembership) {
      written += await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SAVINGS_LOCK_PREFIX + membershipId})::bigint)`;
        const already = new Set(
          (
            await tx.savingsLedgerEntry.findMany({
              where: { membershipId, type: 'SETORAN', sourceTransactionId: { in: list.map((p) => p.transactionId) } },
              select: { sourceTransactionId: true }
            })
          ).map((e) => e.sourceTransactionId)
        );
        // Baca ulang di dalam lock: setoran yang sudah dihapus atau tidak lagi VERIFIED dilewati, dan nilai terbaru yang dipakai
        // (rencana di atas dibuat di luar transaksi dan bisa basi bila aplikasi sedang berjalan).
        const fresh = new Map(
          (
            await tx.wasteTransaction.findMany({
              where: { id: { in: list.map((p) => p.transactionId) }, status: 'VERIFIED', anggotaMembershipId: membershipId },
              select: { id: true, totalValue: true }
            })
          ).map((t) => [t.id, Math.round(Number(t.totalValue))])
        );
        const last = await tx.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } });
        let balance = last ? Number(last.balanceAfter) : 0;
        let n = 0;
        for (const planned of list) {
          const amount = fresh.get(planned.transactionId);
          if (already.has(planned.transactionId) || amount === undefined || amount <= 0) continue;
          const p = { ...planned, amount };
          balance = nextBalance(balance, p.amount);
          await tx.savingsLedgerEntry.create({
            data: {
              membershipId,
              type: 'SETORAN',
              amount: p.amount,
              balanceAfter: balance,
              sourceTransactionId: p.transactionId,
              occurredAt: p.occurredAt,
              note: 'Backfill setoran terverifikasi'
            }
          });
          n += 1;
        }
        return n;
      });
    }
    console.log(`\nAPPLY selesai: ${written} baris SETORAN ditulis.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
