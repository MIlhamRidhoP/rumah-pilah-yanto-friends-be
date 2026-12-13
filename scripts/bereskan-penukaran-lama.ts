/**
 * Keputusan tim No. 12: bereskan penukaran hadiah DIGITAL/PARTNER lama yang berstatus FULFILLED
 * tanpa deliveryNote menjadi PENDING kembali lewat transaksi resmi + AuditLog.
 *
 * Pemakaian:
 *   pnpm exec tsx scripts/bereskan-penukaran-lama.ts                                  # dry-run (bawaan)
 *   pnpm exec tsx scripts/bereskan-penukaran-lama.ts --apply --confirm-db=rumahpilah  # terapkan
 */
import { PrismaClient } from '@green-community/database';
import { reopenLegacyRedemptions } from '../src/rewards/reopen-legacy-redemptions';

const APPLY = process.argv.includes('--apply');
const CONFIRM_ARG = process.argv.find((a) => a.startsWith('--confirm-db='));
const CONFIRM_DB = CONFIRM_ARG ? CONFIRM_ARG.slice('--confirm-db='.length) : null;

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    console.log(`Database tujuan: ${db}`);
    console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY-RUN (tidak menulis apa pun)'}`);

    if (APPLY && CONFIRM_DB !== db) {
      throw new Error(`Ditolak: --apply wajib menyertakan --confirm-db=${db} agar cocok dengan database aktif.`);
    }

    const res = await reopenLegacyRedemptions(prisma, { apply: APPLY, actorId: null });
    console.log(`Penukaran DIGITAL/PARTNER FULFILLED tanpa deliveryNote ditemukan: ${res.found}`);
    for (const item of res.items) {
      console.log(`  - ${item.id} | ${item.method} | ${item.rewardName} | ${item.redeemedAt.toISOString()}`);
    }
    if (APPLY) {
      console.log(`Selesai: ${res.reopened} penukaran dikembalikan ke PENDING (AuditLog tercatat).`);
    } else {
      console.log('Dry-run selesai. Tidak ada data yang diubah.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
