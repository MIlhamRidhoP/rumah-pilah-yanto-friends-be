import { randomBytes } from 'crypto';
import { PrismaClient, WasteFacility } from '@prisma/client';
import { hashPassword } from '../src/password';

/** Single client shared by seed.ts (essential) and seed-demo.ts. Each entrypoint owns
 * the connection lifecycle and calls prisma.$disconnect() in its own finally block. */
export const prisma = new PrismaClient();

/** Reads a seed password from env (for reproducible local dev logins) or generates a random one per run. Never hardcoded, never logged. */
export function resolveSeedPassword(envVar: string): string {
  return process.env[envVar] ?? randomBytes(12).toString('base64url');
}

/**
 * Shared demo password for the additional komunitas accounts (local dev/testing only).
 * Read from SEED_DEMO_PASSWORD. When unset, falls back to the public default 'Demo#2026' only if NODE_ENV is not
 * 'production'; in production an unset value is refused (the seeds also refuse to run in production at all).
 * Never logged. Existing users are not updated on re-seed (upsert with empty update), so set it BEFORE the first run.
 */
export function resolveDemoPassword(): string {
  const fromEnv = process.env.SEED_DEMO_PASSWORD;
  if (fromEnv) return fromEnv;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Ditolak: SEED_DEMO_PASSWORD wajib diisi bila NODE_ENV=production (sandi bawaan hanya untuk lokal).');
  }
  return 'Demo#2026';
}

export async function createMemberUser(params: { email: string; name: string; phone?: string; password: string }) {
  return prisma.user.upsert({
    where: { email: params.email },
    update: {},
    create: {
      email: params.email,
      name: params.name,
      phone: params.phone,
      passwordHash: hashPassword(params.password),
      emailVerifiedAt: new Date()
    }
  });
}

export async function createMembership(params: {
  userId: string;
  komunitasId: string;
  role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA';
  memberCode: string;
  rtRw?: string;
}) {
  return prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId: params.userId, komunitasId: params.komunitasId, role: params.role } },
    update: {},
    create: { userId: params.userId, komunitasId: params.komunitasId, role: params.role, memberCode: params.memberCode, rtRw: params.rtRw }
  });
}

/** Approximate rupiah/kg used only to compute demo totalValue — not tied to the waste catalog. */
export const DEMO_PRICE_PER_KG: Record<WasteFacility, number> = {
  PLASTIK: 3000,
  KERTAS: 2000,
  BESI: 8000,
  LOGAM: 12000,
  KACA: 500,
  ELEKTRONIK: 2500,
  ORGANIK: 300,
  CAMPUR: 1500,
  LAIN_LAIN: 500,
  INSENERATOR: 0,
  BIJIH_PLASTIK: 4000
};

/** Seeds a batch of "setoran" (drop-off) transactions for a komunitas's achievement stats, skipped if it already has activity. */
export async function seedAchievementTransactions(
  komunitasId: string,
  petugasMembershipId: string,
  anggotaMembershipId: string | undefined,
  entries: Array<{ wasteType: WasteFacility; totalWeightKg: number; daysAgo: number; notes: string }>
) {
  const existingCount = await prisma.wasteTransaction.count({ where: { komunitasId } });
  if (existingCount >= entries.length) return;

  let runningPoints = 0;
  if (anggotaMembershipId) {
    const existingPts = await prisma.pointsLedgerEntry.aggregate({
      where: { membershipId: anggotaMembershipId },
      _sum: { points: true }
    });
    runningPoints = existingPts._sum.points ?? 0;
  }

  for (const entry of entries) {
    const unitPrice = DEMO_PRICE_PER_KG[entry.wasteType];
    const subtotal = entry.totalWeightKg * unitPrice;
    const txDate = new Date(Date.now() - entry.daysAgo * 24 * 60 * 60 * 1000);
    const tx = await prisma.wasteTransaction.create({
      data: {
        komunitasId,
        petugasMembershipId,
        anggotaMembershipId,
        wasteType: entry.wasteType,
        status: 'VERIFIED',
        totalWeightKg: entry.totalWeightKg,
        totalValue: subtotal,
        notes: entry.notes,
        weighedAt: txDate,
        createdAt: txDate,
        lines: {
          create: [
            {
              material: entry.wasteType.replace(/_/g, ' '),
              wasteType: entry.wasteType,
              direction: 'OUTPUT',
              qty: entry.totalWeightKg,
              uom: 'KG',
              unitPrice,
              subtotal
            }
          ]
        }
      }
    });
    if (anggotaMembershipId) {
      const points = Math.round(entry.totalWeightKg * 3) + 1;
      runningPoints += points;
      await prisma.pointsLedgerEntry.create({
        data: {
          membershipId: anggotaMembershipId,
          transactionId: tx.id,
          type: 'EARN',
          points,
          balanceAfter: runningPoints,
          description: `Setoran ${entry.wasteType.replace(/_/g, ' ')}`,
          createdAt: txDate
        }
      });
    }
  }
}

export interface KomunitasSeedInput {
  slug: string;
  name: string;
  contactName?: string;
  contactPhone?: string;
  description?: string;
  kecamatan: string;
  kelurahan: string;
  address: string;
  lat?: number;
  lng?: number;
  facilities: WasteFacility[];
  verificationStatus: 'PENDING' | 'REVIEW' | 'APPROVED' | 'REJECTED';
  verifiedAt?: Date;
}

/** Upserts a Komunitas with its physical drop-off location, enabled facilities and
 * verification status — mirrors KomunitasService.register(). */
export async function upsertKomunitas(input: KomunitasSeedInput) {
  const locationData = {
    kecamatan: input.kecamatan,
    kelurahan: input.kelurahan,
    address: input.address,
    lat: input.lat,
    lng: input.lng,
    facilities: input.facilities,
    verificationStatus: input.verificationStatus,
    verifiedAt: input.verifiedAt
  };

  return prisma.komunitas.upsert({
    where: { slug: input.slug },
    update: {
      name: input.name,
      ...(input.contactName ? { contactName: input.contactName } : {}),
      ...(input.contactPhone ? { contactPhone: input.contactPhone } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...locationData
    },
    create: {
      name: input.name,
      slug: input.slug,
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      description: input.description,
      ...locationData
    }
  });
}

/** Links a komunitas to its earliest active pengurus as the public narahubung, and opts
 * that pengurus's phone in — mirrors the 20260902230000 backfill. */
export async function linkNarahubung(komunitasId: string) {
  const pengurus = await prisma.komunitasMembership.findFirst({
    where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
    orderBy: { joinedAt: 'asc' }
  });
  if (!pengurus) return;
  await prisma.komunitas.update({
    where: { id: komunitasId },
    data: { contactMembershipId: pengurus.id, contactName: null, contactPhone: null }
  });
  await prisma.user.update({ where: { id: pengurus.userId }, data: { phonePublic: true } });
}
