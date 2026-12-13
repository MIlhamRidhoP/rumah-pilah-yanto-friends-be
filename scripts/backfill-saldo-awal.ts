/**
 * Keputusan tim No. 2: Backfill satu baris SALDO_AWAL saat Tabungan Rupiah dinyalakan.
 *
 * Untuk tiap keanggotaan ANGGOTA aktif di komunitas yang memakai rupiah (`rewardDisplay` RUPIAH atau BOTH):
 * - Hitung saldo akhir = total nilai setoran VERIFIED (`totalValue`) dikurangi uang tunai yang sudah diterima
 *   (`cashPaidAmount`, atau `totalValue` bila `cashPaidAt != null` dan `cashPaidAmount == null`).
 * - Lewati keanggotaan yang sudah punya baris `SavingsLedgerEntry` (idempoten) atau saldo akhir <= 0.
 * - Saat `--apply`, wajib `--confirm-db=<nama>` dan `SAVINGS_LEDGER_WRITE=true`; menulis tepat SATU baris
 *   `SALDO_AWAL` lewat `SavingsService.appendEntry` (advisory lock + rantai `seq`).
 *
 * SKRIP MANUAL: tidak dipanggil dari migrasi, build, atau deploy.
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm exec tsx scripts/backfill-saldo-awal.ts                                     # dry-run (bawaan)
 *   SAVINGS_LEDGER_WRITE=true pnpm exec tsx scripts/backfill-saldo-awal.ts --apply --confirm-db=<nama>
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@green-community/database';
import type { PrismaService } from '../src/prisma/prisma.service';
import { SavingsService } from '../src/savings/savings.service';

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

interface SaldoAwalPlan {
  membershipId: string;
  anggotaName: string;
  komunitasName: string;
  depositCount: number;
  totalVerifiedValue: number;
  totalCashPaid: number;
  saldoAwal: number;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmDb = args.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);

  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  const savings = new SavingsService(prisma as unknown as PrismaService, { get: (k) => process.env[k] });

  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply) {
      if (confirmDb !== target.db) {
        throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);
      }
      if (!savings.isWriteEnabled()) {
        throw new Error('Ditolak: --apply membutuhkan SAVINGS_LEDGER_WRITE=true.');
      }
    }

    const memberships = await prisma.komunitasMembership.findMany({
      where: {
        role: 'ANGGOTA',
        status: 'ACTIVE',
        komunitas: { rewardDisplay: { in: ['RUPIAH', 'BOTH'] } }
      },
      include: {
        user: { select: { name: true } },
        komunitas: { select: { name: true, rewardDisplay: true } }
      },
      orderBy: [{ komunitasId: 'asc' }, { joinedAt: 'asc' }]
    });

    const membershipIds = memberships.map((m) => m.id);
    const [existingLedger, verifiedDeposits] = await Promise.all([
      prisma.savingsLedgerEntry.findMany({
        where: { membershipId: { in: membershipIds } },
        select: { membershipId: true },
        distinct: ['membershipId']
      }),
      prisma.wasteTransaction.findMany({
        where: { anggotaMembershipId: { in: membershipIds }, status: 'VERIFIED', deletedAt: null },
        select: { anggotaMembershipId: true, totalValue: true, cashPaidAt: true, cashPaidAmount: true }
      })
    ]);

    const hasLedger = new Set(existingLedger.map((e) => e.membershipId));
    const txByMember = new Map<string, typeof verifiedDeposits>();
    for (const tx of verifiedDeposits) {
      if (!tx.anggotaMembershipId) continue;
      const list = txByMember.get(tx.anggotaMembershipId) ?? [];
      list.push(tx);
      txByMember.set(tx.anggotaMembershipId, list);
    }

    const plans: SaldoAwalPlan[] = [];
    let skippedHasLedger = 0;
    let skippedZeroOrNegative = 0;

    for (const m of memberships) {
      if (hasLedger.has(m.id)) {
        skippedHasLedger += 1;
        continue;
      }
      const list = txByMember.get(m.id) ?? [];
      let totalVerifiedValue = 0;
      let totalCashPaid = 0;
      for (const tx of list) {
        const val = Number(tx.totalValue);
        totalVerifiedValue += val;
        if (tx.cashPaidAt) {
          totalCashPaid += tx.cashPaidAmount !== null ? Number(tx.cashPaidAmount) : val;
        }
      }
      const saldoAwal = Math.round((totalVerifiedValue - totalCashPaid) * 100) / 100;
      if (saldoAwal <= 0) {
        skippedZeroOrNegative += 1;
        continue;
      }
      plans.push({
        membershipId: m.id,
        anggotaName: m.user.name,
        komunitasName: m.komunitas.name,
        depositCount: list.length,
        totalVerifiedValue,
        totalCashPaid,
        saldoAwal
      });
    }

    console.log(`Keanggotaan ANGGOTA aktif di komunitas rupiah/keduanya: ${memberships.length}`);
    console.log(`Lewati (sudah punya buku tabungan): ${skippedHasLedger}`);
    console.log(`Lewati (saldo <= 0): ${skippedZeroOrNegative}`);
    console.log(`Rencana tulis SALDO_AWAL: ${plans.length} anggota`);
    for (const p of plans) {
      console.log(
        `  - [${p.komunitasName}] ${p.anggotaName} (${p.depositCount} setoran): nilai Rp ${p.totalVerifiedValue.toLocaleString('id-ID')} - tunai Rp ${p.totalCashPaid.toLocaleString('id-ID')} => SALDO_AWAL Rp ${p.saldoAwal.toLocaleString('id-ID')}`
      );
    }

    if (!apply) {
      console.log('Dry-run selesai. Tidak ada data yang ditulis.');
      return;
    }

    let written = 0;
    for (const p of plans) {
      await prisma.$transaction(async (tx) => {
        const existing = await tx.savingsLedgerEntry.findFirst({ where: { membershipId: p.membershipId } });
        if (existing) return;
        await savings.appendEntry(tx, {
          membershipId: p.membershipId,
          type: 'SALDO_AWAL',
          amount: p.saldoAwal,
          idempotencyKey: `saldo-awal:${p.membershipId}`,
          note: `Saldo awal tabungan (${p.depositCount} setoran terverifikasi sebelum buku tabungan diaktifkan)`
        });
        written += 1;
      });
    }
    console.log(`Selesai: ${written} baris SALDO_AWAL ditulis lewat SavingsService.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
