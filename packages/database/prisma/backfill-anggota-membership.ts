/**
 * One-off backfill: every PENGURUS/PETUGAS membership created before the addMember() fix
 * (komunitas.service.ts) was missing the companion ANGGOTA membership that lets them
 * role-switch and appear in anggota counts. This grants it retroactively.
 *
 * Usage: pnpm --filter @green-community/database exec tsx prisma/backfill-anggota-membership.ts
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const ROLE_PREFIX = { ANGGOTA: 'AGT' } as const;

async function main() {
  const staffMemberships = await prisma.komunitasMembership.findMany({
    where: { role: { in: ['PENGURUS', 'PETUGAS'] } },
    select: { userId: true, komunitasId: true },
    distinct: ['userId', 'komunitasId']
  });

  console.log(`Found ${staffMemberships.length} distinct (user, komunitas) staff pairs to check.`);

  let created = 0;
  for (const { userId, komunitasId } of staffMemberships) {
    const existing = await prisma.komunitasMembership.findUnique({
      where: { userId_komunitasId_role: { userId, komunitasId, role: 'ANGGOTA' } }
    });
    if (existing) continue;

    const komunitas = await prisma.komunitas.findUniqueOrThrow({ where: { id: komunitasId } });
    let seq = (await prisma.komunitasMembership.count({ where: { komunitasId, role: 'ANGGOTA' } })) + 1;
    let memberCode = `${ROLE_PREFIX.ANGGOTA}-${komunitas.slug.toUpperCase().slice(0, 12)}-${String(seq).padStart(3, '0')}`;
    // memberCode is globally unique but only keyed on a 12-char slug prefix, so distinct
    // komunitas with similar names/slugs can collide (seen in this dev DB) — probe forward.
    while (await prisma.komunitasMembership.findUnique({ where: { memberCode } })) {
      seq += 1;
      memberCode = `${ROLE_PREFIX.ANGGOTA}-${komunitas.slug.toUpperCase().slice(0, 12)}-${String(seq).padStart(3, '0')}`;
    }

    await prisma.komunitasMembership.create({
      data: { userId, komunitasId, role: 'ANGGOTA', memberCode }
    });
    created += 1;
    console.log(`  + ANGGOTA membership for user ${userId} in ${komunitas.name} (${memberCode})`);
  }

  console.log(`Backfill complete. Created ${created} ANGGOTA membership(s).`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
