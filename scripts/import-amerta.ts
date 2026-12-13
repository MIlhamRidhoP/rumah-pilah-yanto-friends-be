import * as fs from 'fs';
import * as path from 'path';
import { prisma, hashPassword, WasteFacility, TransactionStatus } from '@green-community/database';

/**
 * One-time production import for Komunitas "Amerta": creates the tenant, its two accounts
 * (PENGURUS + PETUGAS — warga/anggota aren't onboarded yet, so only petugas records
 * deposits), a starting catalog, and backfills 3 months (Mei/Juni/Juli 2026) of daily
 * per-RT weighing data from the source spreadsheet as historical WasteTransactions.
 *
 * Safe to re-run: every step is an upsert, and the transaction import is skipped once the
 * expected row count for this import batch already exists.
 *
 * NOTE — placeholder data: kecamatan/kelurahan/address/contact below are NOT verified (the
 * source spreadsheet had no location data and the real address wasn't confirmed). Update
 * these from Profil Komunitas in the app once the real address is confirmed.
 *
 * Usage: pnpm import:amerta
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

const IMPORT_TAG = 'amerta-xlsx-2026';

const KOMUNITAS_SLUG = 'amerta';
const PENGURUS_EMAIL = wajibEnvEmail('IMPORT_AMERTA_PENGURUS_EMAIL');
const PENGURUS_PASSWORD = wajibEnv('IMPORT_AMERTA_PENGURUS_PASSWORD');
const PETUGAS_EMAIL = wajibEnvEmail('IMPORT_AMERTA_PETUGAS_EMAIL');
const PETUGAS_PASSWORD = wajibEnv('IMPORT_AMERTA_PETUGAS_PASSWORD');

// RT -> membership rtRw tag stored on transactions (no per-RT anggota exists yet, so this
// lives in WasteTransaction.metadata.rt rather than a KomunitasMembership.rtRw).
type RtName = 'RT 1' | 'RT 2' | 'RT 7';

const MONTH_INDEX: Record<string, number> = { MEI: 4, JUNI: 5, JULI: 6 }; // 0-indexed JS month, year 2026

interface ImportRow {
  month: 'MEI' | 'JUNI' | 'JULI';
  rt: RtName;
  day: number;
  organik: number;
  botol: number;
  kardus: number;
  duplex: number;
  residu: number;
}

async function upsertKomunitas() {
  return prisma.komunitas.upsert({
    where: { slug: KOMUNITAS_SLUG },
    update: {},
    create: {
      slug: KOMUNITAS_SLUG,
      name: 'Amerta',
      kecamatan: '(belum diisi)',
      kelurahan: '(belum diisi)',
      address: '(alamat belum diisi — lengkapi lewat Profil Komunitas)',
      contactName: 'Pengurus Amerta',
      contactPhone: '0800000000',
      facilities: [WasteFacility.ORGANIK, WasteFacility.PLASTIK, WasteFacility.KERTAS],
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

async function upsertMembership(userId: string, komunitasId: string, role: 'PENGURUS' | 'PETUGAS', memberCode: string) {
  return prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId, komunitasId, role } },
    update: {},
    create: { userId, komunitasId, role, memberCode }
  });
}

/** Amerta's own catalog: reference items for its active facilities, plus two custom items
 * (generic PET bottle, Duplex) the reference catalog doesn't have. */
async function seedCatalog(komunitasId: string) {
  const existing = await prisma.wasteCatalogItem.count({ where: { komunitasId } });
  if (existing > 0) {
    console.log('Amerta catalog already seeded, skipping.');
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
      sku: 'P-AMERTA-01',
      name: 'Botol Plastik (PET) campur',
      category: 'PLASTIK',
      uom: 'KG',
      exampleHints: 'Botol PET campur warna, belum dipilah per grade',
      currentPrice: null
    }
  });
  await prisma.wasteCatalogItem.create({
    data: {
      komunitasId,
      sku: 'K-AMERTA-01',
      name: 'Duplex',
      category: 'KERTAS',
      uom: 'KG',
      exampleHints: 'Karton duplex (kemasan dus makanan/obat), beda grade dari kardus',
      currentPrice: null
    }
  });

  console.log(`Seeded ${reference.length + 2} catalog items for Amerta.`);
}

async function importTransactions(komunitasId: string, petugasMembershipId: string, komunitasRewardDisplay: 'POINTS' | 'RUPIAH' | 'BOTH') {
  const dataPath = path.join(__dirname, 'amerta-import-data.json');
  const rows: ImportRow[] = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

  const existingCount = await prisma.wasteTransaction.count({
    where: { komunitasId, metadata: { path: ['importSource'], equals: IMPORT_TAG } }
  });
  if (existingCount >= rows.length) {
    console.log(`Already imported (${existingCount}/${rows.length} rows found), skipping transaction import.`);
    return;
  }

  const catalogItems = await prisma.wasteCatalogItem.findMany({ where: { komunitasId } });
  const kardusItem = catalogItems.find((i) => i.sku === 'K-01');
  const duplexItem = catalogItems.find((i) => i.sku === 'K-AMERTA-01');
  const botolItem = catalogItems.find((i) => i.sku === 'P-AMERTA-01');

  let created = 0;
  for (const row of rows) {
    const createdAt = new Date(2026, MONTH_INDEX[row.month], row.day, 9, 0, 0);

    const lines: {
      material: string;
      wasteType: WasteFacility;
      catalogItemId?: string;
      qty: number;
      uom: 'KG';
      unitPrice: number;
      subtotal: number;
    }[] = [];
    if (row.organik > 0) {
      lines.push({ material: 'Organik', wasteType: WasteFacility.ORGANIK, qty: row.organik, uom: 'KG', unitPrice: 0, subtotal: 0 });
    }
    if (row.botol > 0) {
      lines.push({
        material: 'Botol Plastik (PET) campur',
        wasteType: WasteFacility.PLASTIK,
        catalogItemId: botolItem?.id,
        qty: row.botol,
        uom: 'KG',
        unitPrice: 0,
        subtotal: 0
      });
    }
    if (row.kardus > 0) {
      lines.push({
        material: 'Kardus',
        wasteType: WasteFacility.KERTAS,
        catalogItemId: kardusItem?.id,
        qty: row.kardus,
        uom: 'KG',
        unitPrice: 0,
        subtotal: 0
      });
    }
    if (row.duplex > 0) {
      lines.push({
        material: 'Duplex',
        wasteType: WasteFacility.KERTAS,
        catalogItemId: duplexItem?.id,
        qty: row.duplex,
        uom: 'KG',
        unitPrice: 0,
        subtotal: 0
      });
    }
    if (lines.length === 0 && row.residu <= 0) continue;

    const primaryLine = lines.reduce((max, l) => (l.qty > (max?.qty ?? -1) ? l : max), lines[0]);
    const totalWeightKg = lines.reduce((sum, l) => sum + l.qty, 0);

    await prisma.wasteTransaction.create({
      data: {
        komunitasId,
        petugasMembershipId,
        wasteType: primaryLine ? primaryLine.wasteType : WasteFacility.ORGANIK,
        rewardDisplay: komunitasRewardDisplay,
        status: TransactionStatus.VERIFIED,
        selfReported: false,
        notes: `Impor data historis ${row.rt} - ${row.month} 2026`,
        totalWeightKg,
        totalValue: 0,
        metadata: { importSource: IMPORT_TAG, rt: row.rt, residuKg: row.residu },
        createdAt,
        lines: { create: lines }
      }
    });
    created += 1;
  }

  console.log(`Imported ${created} historical transactions (residu tracked in metadata.residuKg, not as a line).`);
}

async function main() {
  console.log('Importing Komunitas Amerta...');

  const komunitas = await upsertKomunitas();

  const pengurusUser = await upsertUser(PENGURUS_EMAIL, 'Pengurus Amerta', PENGURUS_PASSWORD);
  const petugasUser = await upsertUser(PETUGAS_EMAIL, 'Petugas Amerta', PETUGAS_PASSWORD);

  const pengurusMembership = await upsertMembership(pengurusUser.id, komunitas.id, 'PENGURUS', 'PGR-AMERTA-001');
  const petugasMembership = await upsertMembership(petugasUser.id, komunitas.id, 'PETUGAS', 'PTG-AMERTA-001');

  await prisma.komunitas.update({
    where: { id: komunitas.id },
    data: { contactMembershipId: pengurusMembership.id, contactName: null, contactPhone: null }
  });

  await seedCatalog(komunitas.id);
  await importTransactions(komunitas.id, petugasMembership.id, komunitas.rewardDisplay);

  console.log('Done.');
  console.log(`Pengurus login: ${PENGURUS_EMAIL} (sandi dari variabel lingkungan)`);
  console.log(`Petugas login: ${PETUGAS_EMAIL} (sandi dari variabel lingkungan)`);
  console.log('Reminder: kecamatan/kelurahan/address/contact are placeholders — update via Profil Komunitas.');
}

main()
  .catch((error) => {
    console.error('Import failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
