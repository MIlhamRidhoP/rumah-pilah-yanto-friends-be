/**
 * Seed LOKAL untuk menguji layar Anggota (PR 1). HANYA untuk database lokal/demo. JANGAN PERNAH dijalankan ke produksi.
 *
 * Membuat setoran contoh untuk anggota demo (agus.s@gmail.com, kode AGT-MELATI-001) agar semua keadaan layar bisa dilihat:
 *   1. Terverifikasi (Plastik 5,5 kg, poin +2.860, ledger dengan ID mentah di deskripsi seperti data lama)
 *   2. Menunggu verifikasi (Plastik 5,5 kg)
 *   3. Dikoreksi (Kardus 4,0 kg menjadi 3,5 kg; ada metadata.correction + AuditLog)
 *   4. Dikoreksi versi lama (hanya AuditLog, tanpa metadata.correction: menguji cadangan isCorrected)
 *   5. Tanggal timbang mundur 40 hari (dicatat hari ini, ditimbang bulan lalu)
 *   6. Ditolak (dengan alasan)
 *   7. Disetor di komunitas LAIN (anggota bukan anggota komunitas itu: menguji akses baca setoran milik sendiri)
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm --filter @green-community/database exec tsx prisma/seed-anggota-demo.ts            # dry-run (tidak menulis apa pun)
 *   pnpm --filter @green-community/database exec tsx prisma/seed-anggota-demo.ts --apply    # menulis data
 *   pnpm --filter @green-community/database exec tsx prisma/seed-anggota-demo.ts --reset    # menghapus data seed ini saja
 *
 * Aman diulang: baris seed ditandai metadata.seedAnggotaDemo = true.
 *
 * Penjagaan database (semua harus lolos SEBELUM ada data dibaca atau ditulis):
 *   1. URL koneksi dibaca dari DATABASE_URL (env atau .env), lalu URL ITU juga yang dipakai Prisma (process.env.DATABASE_URL
 *      diisi ulang sebelum seed-helpers dimuat), jadi yang divalidasi persis yang dipakai.
 *   2. Host harus localhost/127.0.0.1/::1. Parameter host, hostaddr, atau service pada URL ditolak (bisa mengalihkan koneksi).
 *   3. Setelah terhubung, server ditanya siapa dirinya: nama database harus sama dengan URL, port server harus sama dengan port
 *      di URL (beda = ciri tunnel/port-forward ke server lain), dan alamat server tidak boleh publik.
 *   Batas: tidak ada program yang bisa mendeteksi SEMUA tunnel (mis. tunnel ke port yang sama dengan server privat). Penjagaan ini
 *   menutup kasus yang umum; tetap periksa sendiri database tujuan yang ditampilkan di baris pertama keluaran.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '@prisma/client';

// seed-helpers membuat PrismaClient begitu dimuat. Karena itu dimuat dengan import dinamis di main() SETELAH URL divalidasi
// dan process.env.DATABASE_URL diisi ulang, supaya koneksi yang dipakai persis URL yang sudah divalidasi.
type SeedHelpers = typeof import('./seed-helpers');
let prisma!: SeedHelpers['prisma'];
let createMemberUser!: SeedHelpers['createMemberUser'];
let createMembership!: SeedHelpers['createMembership'];
let resolveSeedPassword!: SeedHelpers['resolveSeedPassword'];

const TAG = 'seedAnggotaDemo';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const candidate of [join(__dirname, '..', '.env'), join(__dirname, '..', '..', '..', '.env')]) {
    if (!existsSync(candidate)) continue;
    const match = readFileSync(candidate, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL tidak ditemukan');
}

/** Parameter URL yang bisa mengalihkan koneksi ke server lain walau host di URL tampak lokal. */
const REDIRECTING_PARAMS = ['host', 'hostaddr', 'service'];

/** Alamat IP server yang boleh dianggap lokal: loopback atau jaringan privat (Docker memakai 172.16/12). Alamat publik ditolak. */
function isLoopbackOrPrivate(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Tahap 1-2: validasi URL (tanpa menyambung). Mengembalikan URL mentah (untuk Prisma) dan hasil parsingnya. */
function assertLocalDatabaseUrl(): { raw: string; url: URL } {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Ditolak: NODE_ENV=production. Seed ini hanya untuk database lokal.');
  }
  const raw = resolveDatabaseUrl();
  const url = new URL(raw);
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`Ditolak: host database "${url.hostname}" bukan localhost. Seed ini hanya untuk database lokal.`);
  }
  for (const key of REDIRECTING_PARAMS) {
    if (url.searchParams.has(key)) {
      throw new Error(`Ditolak: URL database memuat parameter "${key}" yang bisa mengalihkan koneksi ke server lain.`);
    }
  }
  return { raw, url };
}

/** Tahap 3: setelah terhubung, cocokkan identitas server yang sebenarnya dengan URL. Mengembalikan ringkasan untuk ditampilkan. */
async function verifyConnectedServer(url: URL): Promise<string> {
  const rows = await prisma.$queryRaw<{ db: string; addr: string | null; port: string }[]>`
    select current_database() as db, host(inet_server_addr()) as addr, current_setting('port') as port
  `;
  const { db, addr, port } = rows[0];
  const expectedDb = decodeURIComponent(url.pathname.replace('/', ''));
  const expectedPort = url.port || '5432';
  if (db !== expectedDb) {
    throw new Error(`Ditolak: server melaporkan database "${db}", URL menyebut "${expectedDb}".`);
  }
  if (port !== expectedPort) {
    throw new Error(
      `Ditolak: port server sebenarnya (${port}) berbeda dari port di URL (${expectedPort}). Itu ciri tunnel/port-forward ke server lain.`
    );
  }
  if (addr !== null && !isLoopbackOrPrivate(addr)) {
    throw new Error(`Ditolak: server melaporkan alamat publik ${addr}. Seed ini hanya untuk database lokal.`);
  }
  return `${url.hostname}:${expectedPort}/${db} (server ${addr ?? 'socket lokal'}, port ${port})`;
}

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

interface PlannedTx {
  key: string;
  label: string;
  komunitas: 'A' | 'B';
  status: 'VERIFIED' | 'SUBMITTED' | 'REJECTED';
  createdAt: Date;
  weighedAt: Date;
  sku?: string;
  material: string;
  qty: number;
  unitPrice: number;
  uom: 'KG';
  wasteType: 'PLASTIK' | 'KERTAS' | 'LOGAM';
  corrected?: { fromQty: number; style: 'metadata' | 'auditOnly' };
  rejectionReason?: string;
  rawIdDescription?: boolean;
}

const PLAN: PlannedTx[] = [
  { key: 'tuntas-lama', label: 'Terverifikasi (Plastik 5,5 kg)', komunitas: 'A', status: 'VERIFIED', createdAt: ago(3 * DAY), weighedAt: ago(3 * DAY), sku: 'P-10', material: 'Botol PET', qty: 5.5, unitPrice: 5200, uom: 'KG', wasteType: 'PLASTIK', rawIdDescription: true },
  { key: 'koreksi-metadata', label: 'Dikoreksi (Kardus 4,0 menjadi 3,5 kg)', komunitas: 'A', status: 'VERIFIED', createdAt: ago(6 * DAY), weighedAt: ago(6 * DAY), sku: 'K-01', material: 'Kardus bersih', qty: 3.5, unitPrice: 2200, uom: 'KG', wasteType: 'KERTAS', corrected: { fromQty: 4, style: 'metadata' } },
  { key: 'koreksi-lama', label: 'Dikoreksi versi lama, hanya AuditLog (Aluminium 1,0 kg)', komunitas: 'A', status: 'VERIFIED', createdAt: ago(8 * DAY), weighedAt: ago(8 * DAY), sku: 'M-02', material: 'Aluminium kaleng', qty: 1, unitPrice: 12000, uom: 'KG', wasteType: 'LOGAM', corrected: { fromQty: 1.4, style: 'auditOnly' } },
  { key: 'tanggal-mundur', label: 'Tanggal timbang mundur 40 hari (Plastik 2,0 kg)', komunitas: 'A', status: 'VERIFIED', createdAt: ago(5 * 60 * 1000), weighedAt: ago(40 * DAY), sku: 'P-10', material: 'Botol PET', qty: 2, unitPrice: 5200, uom: 'KG', wasteType: 'PLASTIK' },
  { key: 'ditolak', label: 'Ditolak (Kardus 1,0 kg)', komunitas: 'A', status: 'REJECTED', createdAt: ago(10 * DAY), weighedAt: ago(10 * DAY), sku: 'K-01', material: 'Kardus bersih', qty: 1, unitPrice: 2200, uom: 'KG', wasteType: 'KERTAS', rejectionReason: 'Sampah basah dan bercampur.' },
  { key: 'komunitas-lain', label: 'Disetor di komunitas lain (Plastik 2,5 kg)', komunitas: 'B', status: 'VERIFIED', createdAt: ago(2 * DAY), weighedAt: ago(2 * DAY), material: 'Botol PET', qty: 2.5, unitPrice: 5000, uom: 'KG', wasteType: 'PLASTIK' },
  { key: 'menunggu', label: 'Menunggu verifikasi (Plastik 5,5 kg)', komunitas: 'A', status: 'SUBMITTED', createdAt: ago(60 * 60 * 1000), weighedAt: ago(60 * 60 * 1000), sku: 'P-10', material: 'Botol PET', qty: 5.5, unitPrice: 5200, uom: 'KG', wasteType: 'PLASTIK' }
];

async function reset(): Promise<void> {
  const tagged = await prisma.wasteTransaction.findMany({ where: { metadata: { path: [TAG], equals: true } }, select: { id: true } });
  const ids = tagged.map((t) => t.id);
  if (ids.length === 0) {
    console.log('Tidak ada data seed untuk dihapus.');
    return;
  }
  await prisma.$transaction([
    prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: ids } } }),
    prisma.auditLog.deleteMany({ where: { entityType: 'WasteTransaction', entityId: { in: ids } } }),
    prisma.wasteTransaction.deleteMany({ where: { id: { in: ids } } })
  ]);
  console.log(`Dihapus: ${ids.length} setoran seed beserta ledger poin dan audit lognya. (Komunitas B dan akun petugas B dibiarkan.)`);
}

async function main(): Promise<void> {
  const { raw, url: dbUrl } = assertLocalDatabaseUrl();
  process.env.DATABASE_URL = raw; // koneksi Prisma memakai URL yang baru divalidasi, bukan hasil pencarian .env lain
  const helpers = await import('./seed-helpers');
  prisma = helpers.prisma;
  createMemberUser = helpers.createMemberUser;
  createMembership = helpers.createMembership;
  resolveSeedPassword = helpers.resolveSeedPassword;
  const target = await verifyConnectedServer(dbUrl);
  const mode = process.argv.includes('--reset') ? 'reset' : process.argv.includes('--apply') ? 'apply' : 'dry-run';
  console.log(`Database tujuan: ${target}  |  mode: ${mode}`);

  if (mode === 'reset') {
    await reset();
    return;
  }

  const komunitasA = await prisma.komunitas.findUnique({ where: { slug: 'melati-hijau' } });
  const agus = await prisma.komunitasMembership.findUnique({ where: { memberCode: 'AGT-MELATI-001' }, include: { user: true } });
  const petugasA = await prisma.komunitasMembership.findUnique({ where: { memberCode: 'PTG-MELATI-001' }, include: { user: true } });
  if (!komunitasA || !agus || !petugasA) {
    throw new Error('Data dasar belum ada (komunitas melati-hijau, AGT-MELATI-001, PTG-MELATI-001). Jalankan seed dasar dulu: pnpm db:seed');
  }

  const existing = await prisma.wasteTransaction.count({ where: { metadata: { path: [TAG], equals: true } } });
  console.log('\nRencana setoran untuk', agus.user.email, `(${agus.memberCode}) di ${komunitasA.name}:`);
  PLAN.forEach((p, i) => console.log(`  ${i + 1}. ${p.label}${p.komunitas === 'B' ? '  [komunitas B]' : ''}`));
  if (existing > 0) {
    console.log(`\nSudah ada ${existing} setoran seed. Jalankan dengan --reset dulu bila ingin membuat ulang.`);
    return;
  }
  if (mode === 'dry-run') {
    console.log('\nDRY-RUN: tidak ada yang ditulis. Tambahkan --apply untuk menulis.');
    return;
  }

  // Komunitas B (untuk menguji setoran di komunitas lain) dengan petugas sendiri, supaya petugas demo tidak punya dua keanggotaan.
  const komunitasB = await prisma.komunitas.upsert({
    where: { slug: 'seed-uji-komunitas-b' },
    update: {},
    create: {
      slug: 'seed-uji-komunitas-b',
      name: 'Seed Uji Komunitas B',
      kecamatan: 'Antapani',
      kelurahan: 'Antapani Tengah',
      address: 'Alamat uji seed (bukan data nyata)',
      facilities: ['PLASTIK'],
      verificationStatus: 'APPROVED',
      verifiedAt: new Date()
    }
  });
  const petugasBUser = await createMemberUser({ email: 'petugas.seedb@example.test', name: 'Petugas Seed B', password: resolveSeedPassword('SEED_UJI_B_PASSWORD') });
  const petugasB = await createMembership({ userId: petugasBUser.id, komunitasId: komunitasB.id, role: 'PETUGAS', memberCode: 'PTG-SEEDB-001' });

  const catalogBySku = new Map(
    (await prisma.wasteCatalogItem.findMany({ where: { komunitasId: komunitasA.id } })).map((item) => [item.sku, item] as const)
  );

  // Saldo poin berjalan harus mengikuti urutan waktu.
  let balance = (await prisma.pointsLedgerEntry.findFirst({ where: { membershipId: agus.id }, orderBy: { createdAt: 'desc' } }))?.balanceAfter ?? 0;
  const chronological = [...PLAN].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  for (const p of chronological) {
    const catalogItem = p.sku ? catalogBySku.get(p.sku) : undefined;
    const subtotal = p.qty * p.unitPrice;
    const komunitasId = p.komunitas === 'A' ? komunitasA.id : komunitasB.id;
    const petugasMembership = p.komunitas === 'A' ? petugasA : petugasB;
    const petugasUserId = petugasMembership.userId;

    const metadata: Record<string, unknown> = { [TAG]: true, recordedByUserId: petugasUserId };
    if (p.corrected?.style === 'metadata') metadata.correction = { byUserId: petugasUserId, at: p.createdAt.toISOString() };
    if (p.rejectionReason) metadata.rejection = { reason: p.rejectionReason, at: p.createdAt.toISOString() };

    const tx = await prisma.wasteTransaction.create({
      data: {
        komunitasId,
        petugasMembershipId: petugasMembership.id,
        anggotaMembershipId: agus.id,
        wasteType: p.wasteType,
        status: p.status,
        totalWeightKg: p.qty,
        totalValue: subtotal,
        notes: `[SEED] ${p.label}`,
        metadata: metadata as Prisma.InputJsonValue,
        weighedAt: p.weighedAt,
        createdAt: p.createdAt,
        lines: {
          create: [{ catalogItemId: catalogItem?.id ?? null, material: p.material, wasteType: p.wasteType, qty: p.qty, uom: p.uom, unitPrice: p.unitPrice, subtotal }]
        }
      }
    });

    if (p.status !== 'SUBMITTED') {
      await prisma.auditLog.create({
        data: {
          actorId: petugasUserId,
          action: 'WASTE_TRANSACTION_STATUS_CHANGED',
          entityType: 'WasteTransaction',
          entityId: tx.id,
          diff: { from: 'SUBMITTED', to: p.status, reason: p.rejectionReason ?? null } as Prisma.InputJsonValue,
          createdAt: new Date(p.createdAt.getTime() + 60 * 1000)
        }
      });
    }

    if (p.corrected) {
      await prisma.auditLog.create({
        data: {
          actorId: petugasUserId,
          action: 'WASTE_TRANSACTION_CORRECTED',
          entityType: 'WasteTransaction',
          entityId: tx.id,
          diff: {
            before: { totalWeightKg: p.corrected.fromQty, totalValue: p.corrected.fromQty * p.unitPrice },
            after: { totalWeightKg: p.qty, totalValue: subtotal }
          } as Prisma.InputJsonValue,
          createdAt: new Date(p.createdAt.getTime() + 2 * 60 * 1000)
        }
      });
    }

    if (p.status === 'VERIFIED') {
      const points = Math.round(subtotal * 0.1); // 1 poin = Rp 10
      balance += points;
      await prisma.pointsLedgerEntry.create({
        data: {
          membershipId: agus.id,
          transactionId: tx.id,
          type: 'EARN',
          points,
          balanceAfter: balance,
          description: p.rawIdDescription ? `Setoran ${p.wasteType === 'PLASTIK' ? 'Plastik' : p.wasteType} ${tx.id}` : `Setoran ${p.material}`,
          createdAt: new Date(p.createdAt.getTime() + 60 * 1000)
        }
      });
    }
    console.log(`  dibuat: ${p.label}`);
  }
  console.log(`\nSelesai. Saldo poin ${agus.user.email} sekarang ${balance}.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma?.$disconnect());
