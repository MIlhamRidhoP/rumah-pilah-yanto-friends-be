import * as fs from 'fs';
import * as path from 'path';
import { prisma, hashPassword, WasteFacility, TransactionStatus } from '@green-community/database';

/**
 * One-time production import for "Bank Sampah Bersih Ceria": creates the tenant, its
 * PENGURUS + PETUGAS accounts, the full 62-nasabah roster as ANGGOTA accounts (most have no
 * deposits yet — the roster is imported as-is), a starting catalog, and backfills the 2
 * known weighing sessions (22 & 29 Agustus 2026) as historical WasteTransactions.
 *
 * Nasabah have no email/phone in the source spreadsheet, so each gets a placeholder email
 * (slug.no@bersihceria.local) with a shared password — real, working logins (emailVerifiedAt
 * is set), just not real deliverable mailboxes until the pengurus replaces them with real
 * contact info.
 *
 * Safe to re-run: every step is an upsert, and the transaction import is skipped once the
 * expected row count for this import batch already exists.
 *
 * NOTE — placeholder data: kelurahan/address/contact are NOT verified (kecamatan =
 * Panyileukan per user confirmation; the exact kelurahan/address wasn't). Update these from
 * Profil Komunitas once confirmed.
 *
 * Usage: pnpm import:bersih-ceria
 */

/** Sandi akun impor dibaca dari variabel lingkungan, tidak ditulis di repo (repo publik). */
function wajibEnv(nama: string): string {
  const nilai = process.env[nama];
  if (!nilai || nilai.length < 8) throw new Error(`Set ${nama} (minimal 8 karakter) sebelum menjalankan impor.`);
  return nilai;
}

/** Email akun impor juga dari variabel lingkungan (alamat asli tidak ditulis di repo publik). */
function wajibEnvEmail(nama: string): string {
  const nilai = process.env[nama];
  if (!nilai || !nilai.includes('@')) throw new Error(`Set ${nama} (alamat email) sebelum menjalankan impor.`);
  return nilai;
}

const IMPORT_TAG = 'bersih-ceria-xlsx-2026';

const KOMUNITAS_SLUG = 'bersih-ceria';
const PENGURUS_EMAIL = wajibEnvEmail('IMPORT_BERSIH_CERIA_PENGURUS_EMAIL');
const PENGURUS_PASSWORD = wajibEnv('IMPORT_BERSIH_CERIA_PENGURUS_PASSWORD');
const PETUGAS_EMAIL = wajibEnvEmail('IMPORT_BERSIH_CERIA_PETUGAS_EMAIL');
const PETUGAS_PASSWORD = wajibEnv('IMPORT_BERSIH_CERIA_PETUGAS_PASSWORD');
const ANGGOTA_PASSWORD = wajibEnv('IMPORT_BERSIH_CERIA_ANGGOTA_PASSWORD');
const ANGGOTA_EMAIL_DOMAIN = 'bersihceria.local';

const INDONESIAN_MONTHS: Record<string, number> = {
  januari: 0,
  februari: 1,
  maret: 2,
  april: 3,
  mei: 4,
  juni: 5,
  juli: 6,
  agustus: 7,
  september: 8,
  oktober: 9,
  november: 10,
  desember: 11
};

interface MemberRow {
  no: string;
  nama: string;
  sesi: { tanggal: string | null; plastik: number; kardus: number }[];
}

function parseIndonesianDate(text: string): Date {
  const [day, monthName, year] = text.trim().split(/\s+/);
  const month = INDONESIAN_MONTHS[monthName.toLowerCase()];
  return new Date(parseInt(year, 10), month, parseInt(day, 10), 9, 0, 0);
}

function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/(^\.|\.$)/g, '');
}

async function upsertKomunitas() {
  return prisma.komunitas.upsert({
    where: { slug: KOMUNITAS_SLUG },
    update: {},
    create: {
      slug: KOMUNITAS_SLUG,
      name: 'Bank Sampah Bersih Ceria',
      kecamatan: 'Panyileukan',
      kelurahan: '(belum diisi)',
      address: '(alamat belum diisi — lengkapi lewat Profil Komunitas)',
      contactName: 'Pengurus Bersih Ceria',
      contactPhone: '0800000000',
      facilities: [WasteFacility.PLASTIK, WasteFacility.KERTAS],
      verificationStatus: 'APPROVED',
      verifiedAt: new Date()
    }
  });
}

async function upsertUser(email: string, name: string, password: string) {
  return prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, name, passwordHash: hashPassword(password), emailVerifiedAt: new Date() }
  });
}

async function upsertMembership(userId: string, komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA', memberCode: string) {
  return prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId, komunitasId, role } },
    update: {},
    create: { userId, komunitasId, role, memberCode }
  });
}

async function seedCatalog(komunitasId: string) {
  const existing = await prisma.wasteCatalogItem.count({ where: { komunitasId } });
  if (existing > 0) {
    console.log('Bersih Ceria catalog already seeded, skipping.');
    return;
  }

  const reference = await prisma.wasteCatalogItem.findMany({
    where: { komunitasId: null, category: { in: ['PLASTIK', 'KERTAS'] } }
  });
  for (const item of reference) {
    await prisma.wasteCatalogItem.create({
      data: {
        komunitasId,
        sku: item.sku,
        name: item.name,
        category: item.category,
        uom: item.uom,
        exampleHints: item.exampleHints,
        currentPrice: item.currentPrice,
        status: item.status
      }
    });
  }

  await prisma.wasteCatalogItem.create({
    data: {
      komunitasId,
      sku: 'P-BC-01',
      name: 'Plastik campur (belum dipilah)',
      category: 'PLASTIK',
      uom: 'KG',
      exampleHints: 'Sumber data tidak memilah jenis plastik per grade',
      currentPrice: null
    }
  });

  console.log(`Seeded ${reference.length + 1} catalog items for Bersih Ceria.`);
}

async function importMembersAndTransactions(
  komunitasId: string,
  petugasMembershipId: string,
  komunitasRewardDisplay: 'POINTS' | 'RUPIAH' | 'BOTH'
) {
  const dataPath = path.join(__dirname, 'bersih-ceria-import-data.json');
  const members: MemberRow[] = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

  const totalExpectedTx = members.reduce((sum, m) => sum + m.sesi.length, 0);
  const existingTxCount = await prisma.wasteTransaction.count({
    where: { komunitasId, metadata: { path: ['importSource'], equals: IMPORT_TAG } }
  });
  const txAlreadyDone = existingTxCount >= totalExpectedTx;
  if (txAlreadyDone) {
    console.log(`Transactions already imported (${existingTxCount}/${totalExpectedTx}), will still ensure all 62 members exist.`);
  }

  const catalogItems = await prisma.wasteCatalogItem.findMany({ where: { komunitasId } });
  const kardusItem = catalogItems.find((i) => i.sku === 'K-01');
  const plastikItem = catalogItems.find((i) => i.sku === 'P-BC-01');

  let membersCreated = 0;
  let txCreated = 0;

  for (const member of members) {
    const no = member.no.padStart(3, '0');
    const email = `${slugifyName(member.nama)}.${member.no}@${ANGGOTA_EMAIL_DOMAIN}`;
    const user = await upsertUser(email, member.nama, ANGGOTA_PASSWORD);
    const membership = await upsertMembership(user.id, komunitasId, 'ANGGOTA', `AGT-BERSIH-CERIA-${no}`);
    membersCreated += 1;

    if (txAlreadyDone) continue;

    for (const sesi of member.sesi) {
      if (!sesi.tanggal) continue;

      const lines: {
        material: string;
        wasteType: WasteFacility;
        catalogItemId?: string;
        qty: number;
        uom: 'KG';
        unitPrice: number;
        subtotal: number;
      }[] = [];
      if (sesi.plastik > 0) {
        lines.push({
          material: 'Plastik',
          wasteType: WasteFacility.PLASTIK,
          catalogItemId: plastikItem?.id,
          qty: sesi.plastik,
          uom: 'KG',
          unitPrice: 0,
          subtotal: 0
        });
      }
      if (sesi.kardus > 0) {
        lines.push({
          material: 'Kardus',
          wasteType: WasteFacility.KERTAS,
          catalogItemId: kardusItem?.id,
          qty: sesi.kardus,
          uom: 'KG',
          unitPrice: 0,
          subtotal: 0
        });
      }
      if (lines.length === 0) continue;

      const primaryLine = lines.reduce((max, l) => (l.qty > max.qty ? l : max), lines[0]);
      const totalWeightKg = lines.reduce((sum, l) => sum + l.qty, 0);

      await prisma.wasteTransaction.create({
        data: {
          komunitasId,
          petugasMembershipId,
          anggotaMembershipId: membership.id,
          wasteType: primaryLine.wasteType,
          rewardDisplay: komunitasRewardDisplay,
          status: TransactionStatus.VERIFIED,
          selfReported: false,
          notes: `Impor data historis - ${sesi.tanggal}`,
          totalWeightKg,
          totalValue: 0,
          metadata: { importSource: IMPORT_TAG },
          createdAt: parseIndonesianDate(sesi.tanggal),
          lines: { create: lines }
        }
      });
      txCreated += 1;
    }
  }

  console.log(
    `Upserted ${membersCreated} nasabah accounts (${ANGGOTA_EMAIL_DOMAIN} placeholder emails, sandi dari IMPORT_BERSIH_CERIA_ANGGOTA_PASSWORD).`
  );
  console.log(`Created ${txCreated} historical transactions.`);
}

async function main() {
  console.log('Importing Bank Sampah Bersih Ceria...');

  const komunitas = await upsertKomunitas();

  const pengurusUser = await upsertUser(PENGURUS_EMAIL, 'Pengurus Bersih Ceria', PENGURUS_PASSWORD);
  const petugasUser = await upsertUser(PETUGAS_EMAIL, 'Petugas Bersih Ceria', PETUGAS_PASSWORD);

  const pengurusMembership = await upsertMembership(pengurusUser.id, komunitas.id, 'PENGURUS', 'PGR-BERSIH-CERIA-001');
  const petugasMembership = await upsertMembership(petugasUser.id, komunitas.id, 'PETUGAS', 'PTG-BERSIH-CERIA-001');

  await prisma.komunitas.update({
    where: { id: komunitas.id },
    data: { contactMembershipId: pengurusMembership.id, contactName: null, contactPhone: null }
  });

  await seedCatalog(komunitas.id);
  await importMembersAndTransactions(komunitas.id, petugasMembership.id, komunitas.rewardDisplay);

  console.log('Done.');
  console.log(`Pengurus login: ${PENGURUS_EMAIL} (sandi dari variabel lingkungan)`);
  console.log(`Petugas login: ${PETUGAS_EMAIL} (sandi dari variabel lingkungan)`);
  console.log(`Nasabah login: <slug.nama>.<no>@${ANGGOTA_EMAIL_DOMAIN} (sandi dari IMPORT_BERSIH_CERIA_ANGGOTA_PASSWORD)`);
  console.log('Reminder: kelurahan/address/contact are placeholders — update via Profil Komunitas.');
}

main()
  .catch((error) => {
    console.error('Import failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
