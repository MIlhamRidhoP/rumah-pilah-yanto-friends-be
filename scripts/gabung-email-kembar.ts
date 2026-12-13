/**
 * Keputusan tim No. 31: Cek dan gabungkan akun dengan email kembar beda huruf (`lower(email)` sama).
 *
 * SKRIP MANUAL: tidak dipanggil dari migrasi, build, atau deploy.
 * Untuk setiap kelompok `lower(email)` dengan lebih dari satu akun:
 * - Pertahankan akun terlama (`createdAt ASC, id ASC`) sebagai akun utama.
 * - Pindahkan keanggotaan (atau gabungkan setoran, poin lewat PointsWalletService, dan tabungan lewat SavingsService
 *   bila komunitas & peran bentrok) serta relasi milik akun duplikat ke akun utama.
 * - Nonaktifkan akun duplikat (`status = 'INACTIVE'`, email diubah ke `merged+<id>@merged.invalid`, TIDAK dihapus).
 * - Catat ke `AuditLog` (`USER_DUPLICATE_EMAIL_MERGED`).
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm exec tsx scripts/gabung-email-kembar.ts                              # dry-run (bawaan)
 *   pnpm exec tsx scripts/gabung-email-kembar.ts --apply --confirm-db=<nama>  # menulis
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@green-community/database';
import { PointsWalletService } from '../src/points-wallet/points-wallet.service';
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmDb = args.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);

  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  const pointsWallet = new PointsWalletService(prisma as unknown as PrismaService);
  const savings = new SavingsService(prisma as unknown as PrismaService, { get: () => 'true' });

  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== target.db) {
      throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);
    }

    const groups = await prisma.$queryRaw<{ email_lower: string; cnt: bigint }[]>`
      SELECT lower(email) AS email_lower, COUNT(*) AS cnt
      FROM users
      GROUP BY lower(email)
      HAVING COUNT(*) > 1
    `;

    console.log(`Kelompok email kembar beda huruf ditemukan: ${groups.length}`);
    let mergedAccounts = 0;

    for (const g of groups) {
      const users = await prisma.$queryRaw<{ id: string; email: string; name: string; createdAt: Date }[]>`
        SELECT id, email, name, "createdAt"
        FROM users
        WHERE lower(email) = ${g.email_lower}
        ORDER BY "createdAt" ASC, id ASC
      `;
      if (users.length < 2) continue;
      const [primary, ...duplicates] = users;
      console.log(
        `  - ${g.email_lower}: pertahankan ${primary.id} (${primary.email}), gabungkan ${duplicates.map((d) => `${d.id} (${d.email})`).join(', ')}`
      );

      if (!apply) {
        mergedAccounts += duplicates.length;
        continue;
      }

      for (const dup of duplicates) {
        await prisma.$transaction(async (tx) => {
          const dupMemberships = await tx.komunitasMembership.findMany({ where: { userId: dup.id } });
          for (const dm of dupMemberships) {
            const existingPrimary = await tx.komunitasMembership.findFirst({
              where: { userId: primary.id, komunitasId: dm.komunitasId, role: dm.role }
            });
            if (!existingPrimary) {
              await tx.komunitasMembership.update({ where: { id: dm.id }, data: { userId: primary.id } });
              continue;
            }
            // Bentrok keanggotaan di komunitas & peran sama: pindahkan setoran, poin, tabungan, lalu nonaktifkan dm.
            await tx.wasteTransaction.updateMany({
              where: { anggotaMembershipId: dm.id },
              data: { anggotaMembershipId: existingPrimary.id }
            });
            await tx.wasteTransaction.updateMany({
              where: { petugasMembershipId: dm.id },
              data: { petugasMembershipId: existingPrimary.id }
            });
            await tx.rewardRedemption.updateMany({
              where: { membershipId: dm.id },
              data: { membershipId: existingPrimary.id }
            });
            await tx.savingsWithdrawalRequest.updateMany({
              where: { membershipId: dm.id },
              data: { membershipId: existingPrimary.id }
            });

            const latestPts = await tx.pointsLedgerEntry.findFirst({
              where: { membershipId: dm.id },
              orderBy: { createdAt: 'desc' }
            });
            const ptsBal = latestPts?.balanceAfter ?? 0;
            if (ptsBal !== 0) {
              await pointsWallet.adjustPoints(dm.id, -ptsBal, `Pindah saldo poin ke akun utama ${primary.id} (No. 31)`, tx);
              await pointsWallet.adjustPoints(existingPrimary.id, ptsBal, `Penggabungan saldo poin dari akun duplikat ${dup.id} (No. 31)`, tx);
            }

            const latestSav = await tx.savingsLedgerEntry.findFirst({
              where: { membershipId: dm.id },
              orderBy: { seq: 'desc' }
            });
            const savBal = latestSav ? Number(latestSav.balanceAfter) : 0;
            if (savBal > 0) {
              await savings.appendEntry(tx, {
                membershipId: dm.id,
                type: 'KOREKSI',
                amount: -savBal,
                allowNegativeResult: true,
                note: `Pindah saldo tabungan ke akun utama ${primary.id} (No. 31)`
              });
              await savings.appendEntry(tx, {
                membershipId: existingPrimary.id,
                type: 'KOREKSI',
                amount: savBal,
                note: `Penggabungan saldo tabungan dari akun duplikat ${dup.id} (No. 31)`
              });
            }

            await tx.komunitasMembership.update({ where: { id: dm.id }, data: { status: 'INACTIVE' } });
          }

          await tx.communityPost.updateMany({ where: { authorId: dup.id }, data: { authorId: primary.id } });
          await tx.postComment.updateMany({ where: { authorId: dup.id }, data: { authorId: primary.id } });
          await tx.notification.updateMany({ where: { userId: dup.id }, data: { userId: primary.id } });
          await tx.marketOrder.updateMany({ where: { buyerId: dup.id }, data: { buyerId: primary.id } });

          await tx.user.update({
            where: { id: dup.id },
            data: {
              status: 'INACTIVE',
              email: `merged+${dup.id}@merged.invalid`,
              tokenVersion: { increment: 1 }
            }
          });

          await tx.auditLog.create({
            data: {
              actorId: null,
              action: 'USER_DUPLICATE_EMAIL_MERGED',
              entityType: 'User',
              entityId: dup.id,
              diff: {
                primaryUserId: primary.id,
                mergedUserId: dup.id,
                originalEmail: dup.email
              } as Prisma.InputJsonValue
            }
          });
        });
        mergedAccounts += 1;
      }
    }

    console.log(`Selesai: ${groups.length} kelompok diproses, ${mergedAccounts} akun duplikat ${apply ? 'digabungkan dan dinonaktifkan' : 'direncanakan digabung'}.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
