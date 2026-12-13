/**
 * Dukungan tes untuk modul savings. HANYA berjalan di database uji `rumahpilah_test`:
 * URL diturunkan dari DATABASE_URL dengan nama database diganti, lalu setelah terhubung nama database diperiksa
 * (current_database()). Nama lain ditolak sebelum ada baris yang dibaca atau ditulis.
 * Tidak dipakai oleh kode aplikasi.
 */
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaClient } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from './savings.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { WasteTransactionsService } from '../waste-transactions/waste-transactions.service';

export const TEST_DB_NAME = 'rumahpilah_test';

function resolveBaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const candidate of [join(process.cwd(), '.env'), join(process.cwd(), 'packages', 'database', '.env')]) {
    if (!existsSync(candidate)) continue;
    const match = readFileSync(candidate, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL tidak ditemukan');
}

export function testDatabaseUrl(): string {
  const url = new URL(resolveBaseUrl());
  url.pathname = `/${TEST_DB_NAME}`;
  return url.toString();
}

export async function createTestPrisma(): Promise<PrismaService> {
  const client = new PrismaClient({ datasources: { db: { url: testDatabaseUrl() } } });
  const rows = await client.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (rows[0].db !== TEST_DB_NAME) {
    await client.$disconnect();
    throw new Error(`Ditolak: tes hanya boleh berjalan di ${TEST_DB_NAME}, terhubung ke ${rows[0].db}`);
  }
  return client as unknown as PrismaService;
}

export function fakeConfig(values: Record<string, string | undefined>): { get(key: string): string | undefined } {
  return { get: (key: string) => values[key] };
}

// ---- fixture: semua baris yang dibuat dicatat lalu dihapus per id (tidak ada TRUNCATE)
const created = {
  komunitas: [] as string[],
  users: [] as string[],
  memberships: [] as string[],
  deposits: [] as string[],
  catalogItems: [] as string[]
};
const short = () => randomUUID().slice(0, 8);

export async function makeKomunitas(prisma: PrismaService, withdrawMinDeposits = 7, rewardDisplay: 'POINTS' | 'RUPIAH' | 'BOTH' = 'BOTH') {
  const s = short();
  const k = await prisma.komunitas.create({
    data: {
      name: `Uji ${s}`,
      slug: `uji-${s}`,
      kecamatan: 'Uji',
      kelurahan: 'Uji',
      address: 'Alamat uji',
      withdrawMinDeposits,
      rewardDisplay
    }
  });
  created.komunitas.push(k.id);
  return k;
}

export async function makeUser(prisma: PrismaService) {
  const s = short();
  const u = await prisma.user.create({ data: { email: `uji-${s}@example.test`, name: `Uji ${s}`, passwordHash: 'x' } });
  created.users.push(u.id);
  return u;
}

export async function makeMembership(
  prisma: PrismaService,
  userId: string,
  komunitasId: string,
  role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS' = 'ANGGOTA'
) {
  const m = await prisma.komunitasMembership.create({ data: { userId, komunitasId, role, memberCode: `UJI-${short()}` } });
  created.memberships.push(m.id);
  return m;
}

export async function makeDeposit(
  prisma: PrismaService,
  input: {
    komunitasId: string;
    petugasMembershipId: string;
    anggotaMembershipId: string | null;
    status?: 'VERIFIED' | 'SUBMITTED' | 'REJECTED';
    totalValue?: number;
  }
) {
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId: input.komunitasId,
      petugasMembershipId: input.petugasMembershipId,
      anggotaMembershipId: input.anggotaMembershipId,
      wasteType: 'PLASTIK',
      status: input.status ?? 'VERIFIED',
      totalWeightKg: 1,
      totalValue: input.totalValue ?? 10000
    }
  });
  created.deposits.push(d.id);
  return d;
}

/** Mendaftarkan setoran yang dibuat lewat service (bukan fixture) agar ikut dibersihkan. */
export function trackDeposit(id: string): void {
  created.deposits.push(id);
}

export async function makeCatalogItem(
  prisma: PrismaService,
  input: { komunitasId: string; currentPrice: number | null; createdAt?: Date; priceTiers?: object | null }
) {
  const s = short();
  const item = await prisma.wasteCatalogItem.create({
    data: {
      komunitasId: input.komunitasId,
      sku: `UJI-${s}`,
      name: `Item uji ${s}`,
      category: 'PLASTIK',
      uom: 'KG',
      currentPrice: input.currentPrice,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      ...(input.priceTiers ? { priceTiers: input.priceTiers } : {})
    }
  });
  created.catalogItems.push(item.id);
  return item;
}

export interface TestLine {
  catalogItemId: string | null;
  qty: number;
  unitPrice: number;
  direction?: 'INPUT' | 'OUTPUT';
}

/** Setoran SUBMITTED dengan baris (OUTPUT bawaan). totalValue = jumlah qty x unitPrice baris OUTPUT, seperti create(). */
export async function makeDepositWithLines(
  prisma: PrismaService,
  input: {
    komunitasId: string;
    petugasMembershipId: string;
    anggotaMembershipId: string | null;
    lines: TestLine[];
    weighedAt?: Date | null;
    status?: 'SUBMITTED' | 'VERIFIED';
    metadata?: object;
  }
) {
  const total = input.lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT').reduce((sum, l) => sum + l.qty * l.unitPrice, 0);
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId: input.komunitasId,
      petugasMembershipId: input.petugasMembershipId,
      anggotaMembershipId: input.anggotaMembershipId,
      wasteType: 'PLASTIK',
      status: input.status ?? 'SUBMITTED',
      totalWeightKg: input.lines.reduce((sum, l) => sum + l.qty, 0),
      totalValue: total,
      ...(input.weighedAt !== undefined ? { weighedAt: input.weighedAt } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      lines: {
        create: input.lines.map((l) => ({
          catalogItemId: l.catalogItemId,
          material: 'Bahan uji',
          wasteType: 'PLASTIK' as const,
          direction: l.direction ?? 'OUTPUT',
          qty: l.qty,
          uom: 'KG' as const,
          unitPrice: l.unitPrice,
          subtotal: l.qty * l.unitPrice
        }))
      }
    }
  });
  created.deposits.push(d.id);
  return d;
}

/** Bentuk AuthUser minimal untuk pemanggil service. */
export function authUser(
  userId: string,
  memberships: { membershipId: string; komunitasId: string; role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS' }[],
  globalRole: 'SUPER_ADMIN' | 'REGIONAL_ADMIN' | null = null
): AuthUser {
  return {
    id: userId,
    email: `${userId}@example.test`,
    name: 'Uji',
    avatarUrl: null,
    globalRole,
    memberships: memberships.map((m) => ({ ...m, komunitasName: 'Uji', memberCode: null }))
  } as AuthUser;
}

/** Menghapus HANYA baris yang dibuat fixture ini, urut dari yang bergantung. Hanya di rumahpilah_test. */
export async function cleanupFixtures(prisma: PrismaService): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { actorId: { in: created.users } } });
  await prisma.savingsLedgerEntry.deleteMany({ where: { membershipId: { in: created.memberships } } });
  await prisma.wasteTransaction.deleteMany({ where: { id: { in: created.deposits } } });
  await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: created.catalogItems } } });
  await prisma.komunitasMembership.deleteMany({ where: { id: { in: created.memberships } } });
  await prisma.komunitas.deleteMany({ where: { id: { in: created.komunitas } } });
  await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  for (const key of Object.keys(created) as (keyof typeof created)[]) created[key].length = 0;
}

/**
 * WasteTransactionsService nyata dengan dependensi nyata (kecuali notifikasi, dipalsukan). Event 'points.earn' dialirkan ke
 * PointsWalletService nyata dan janjinya dikumpulkan di `settle()`, sehingga tes menunggu kondisi (semua penanganan event selesai), bukan sleep.
 */
export function buildWasteService(prisma: PrismaService, opts: { ledgerWrite?: boolean } = {}) {
  const emitter = new EventEmitter2();
  const pointsWallet = new PointsWalletService(prisma);
  const pending: Promise<unknown>[] = [];
  emitter.on('points.earn', (payload) => {
    pending.push(pointsWallet.handlePointsEarn(payload));
  });
  const notifications = { notify: async () => undefined };
  const savings = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: opts.ledgerWrite ? 'true' : undefined }));
  const service = new WasteTransactionsService(
    prisma,
    emitter,
    pointsWallet,
    notifications as never,
    new PointRulesService(prisma),
    savings,
    new WasteCatalogService(prisma)
  );
  return { service, savings, settle: () => Promise.all(pending.splice(0)) };
}
