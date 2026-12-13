/**
 * Essential seed — safe to run on every deploy (all upserts, idempotent).
 *
 * Seeds only what a production install must have:
 *   - the TPS Melati komunitas (`melati-hijau`) with its location + facilities
 *   - the global admin (admin@rumahpilah.test)
 *   - the three core TPS Melati accounts (petugas / pengurus / anggota)
 *   - TPS Melati's own waste catalog
 *   - the platform-wide reference catalog (komunitasId = null) — required for
 *     WasteCatalogService.syncCatalogWithFacilities()
 *   - the reward catalog, one knowledge article, and the two platform events
 *
 * Demo/QA data (extra komunitas, extra accounts, sample transactions, points,
 * community links) lives in `seed-demo.ts` and must be run explicitly:
 *   pnpm --filter @green-community/database run seed:demo   (or: pnpm db:seed:demo)
 */
import { WasteCatalogCategory, UnitOfMeasure, RewardCategory, WasteFacility } from '@prisma/client';
import { hashPassword } from '../src/password';
import { prisma, resolveSeedPassword, createMembership, upsertKomunitas, linkNarahubung } from './seed-helpers';

// TPS Melati's own catalog (subset of BSB's 38 SKUs). Also the base the platform
// reference catalog below is built from.
const catalogItems: Array<{
  sku: string;
  name: string;
  category: WasteCatalogCategory;
  uom: UnitOfMeasure;
  exampleHints: string;
  currentPrice: number | null;
}> = [
  {
    sku: 'P-10',
    name: 'PET botol biru muda bersih',
    category: 'PLASTIK',
    uom: 'KG',
    exampleHints: 'Aqua, Le Mineral, Pocari · bening kebiruan, lepas tutup & label',
    currentPrice: 5200
  },
  {
    sku: 'P-11',
    name: 'PET botol bening bersih',
    category: 'PLASTIK',
    uom: 'KG',
    exampleHints: 'Crystalin, Teh Pucuk · bening, lepas tutup & label',
    currentPrice: 5500
  },
  { sku: 'P-05', name: 'PP Gelas Bersih', category: 'PLASTIK', uom: 'KG', exampleHints: 'Aqua Gelas bersih tanpa ring', currentPrice: 3800 },
  {
    sku: 'P-07',
    name: 'PP, HDPE, LDPE warna campur',
    category: 'PLASTIK',
    uom: 'KG',
    exampleHints: 'Ember blowing, botol shampo, jerigen bersih',
    currentPrice: 2700
  },
  { sku: 'P-17', name: 'Plastik Kresek', category: 'PLASTIK', uom: 'KG', exampleHints: 'HD & PP lembaran', currentPrice: 300 },
  {
    sku: 'P-22',
    name: 'Styrofoam bersih',
    category: 'PLASTIK',
    uom: 'KG',
    exampleHints: 'Styrofoam putih tebal, kondisi bersih',
    currentPrice: 2000
  },
  { sku: 'P-23', name: 'Styrofoam kotor', category: 'PLASTIK', uom: 'KG', exampleHints: 'Styrofoam warna, harga sedang ditetapkan', currentPrice: null },
  { sku: 'P-31', name: 'Galon utuh / biji', category: 'PLASTIK', uom: 'PCS', exampleHints: 'Aqua Galon utuh, kode 7', currentPrice: 3500 },
  { sku: 'K-01', name: 'Kardus bersih', category: 'KERTAS', uom: 'KG', exampleHints: 'Kardus tebal, tidak basah', currentPrice: 2200 },
  { sku: 'K-02', name: 'Kertas HVS / koran', category: 'KERTAS', uom: 'KG', exampleHints: 'Kertas putih, koran bekas', currentPrice: 1800 },
  { sku: 'M-01', name: 'Besi tebal', category: 'LOGAM', uom: 'KG', exampleHints: 'Besi cor, plat besi', currentPrice: 3200 },
  { sku: 'M-02', name: 'Aluminium kaleng', category: 'LOGAM', uom: 'KG', exampleHints: 'Kaleng minuman', currentPrice: 12000 },
  { sku: 'G-01', name: 'Botol kaca bening', category: 'KACA', uom: 'KG', exampleHints: 'Botol sirup, botol kecap', currentPrice: 500 },
  { sku: 'L-01', name: 'Ecobrick', category: 'LAIN', uom: 'PCS', exampleHints: 'Botol plastik terisi padat', currentPrice: 0 }
];

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Ditolak: NODE_ENV=production. Seed ini hanya untuk database lokal/uji.');
  }
  console.log('Seeding Green Community database (essential)...');

  // ---------- Komunitas: TPS Melati only ----------
  // Only actively-selectable facility types belong here — keep in sync with
  // SELECTABLE_WASTE_FACILITIES (rumah-pilah-fe/src/lib/waste-types.ts), which excludes
  // retired types (CAMPUR, LAIN_LAIN, BIJIH_PLASTIK).
  const melatiHijau = await upsertKomunitas({
    slug: 'melati-hijau',
    name: 'Komunitas Antapani Hijau',
    kecamatan: 'Antapani',
    kelurahan: 'Antapani Kidul',
    address: 'Jl. Melati Raya No. 12, Antapani, Bandung',
    lat: -6.9147,
    lng: 107.6641,
    facilities: [
      WasteFacility.PLASTIK,
      WasteFacility.ORGANIK,
      WasteFacility.BESI,
      WasteFacility.KERTAS,
      WasteFacility.KACA,
      WasteFacility.INSENERATOR
    ],
    verificationStatus: 'APPROVED',
    contactName: 'Rina Dewanti',
    contactPhone: '0800-0000-0001',
    verifiedAt: new Date()
  });

  // ---------- Users + memberships ----------
  await prisma.user.upsert({
    where: { email: 'admin@rumahpilah.test' },
    update: {},
    create: {
      email: 'admin@rumahpilah.test',
      name: 'Dimas Maulana',
      passwordHash: hashPassword(resolveSeedPassword('SEED_ADMIN_PASSWORD')),
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      // regionScope harus berupa NAMA KECAMATAN (dicocokkan dengan Komunitas.kecamatan), bukan nama wilayah luas; kosong = ditolak.
      globalRoles: { create: { role: 'REGIONAL_ADMIN', regionScope: 'Antapani' } }
    }
  });

  const petugasUser = await prisma.user.upsert({
    where: { email: 'petugas@melati.test' },
    update: {},
    create: {
      email: 'petugas@melati.test',
      name: 'Rina Dewanti',
      passwordHash: hashPassword(resolveSeedPassword('SEED_PETUGAS_PASSWORD')),
      emailVerifiedAt: new Date()
    }
  });
  await prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId: petugasUser.id, komunitasId: melatiHijau.id, role: 'PETUGAS' } },
    update: {},
    create: { userId: petugasUser.id, komunitasId: melatiHijau.id, role: 'PETUGAS', memberCode: 'PTG-MELATI-001' }
  });
  // A petugas/pengurus is also a regular member of their own komunitas, so they can role-switch to Anggota.
  await createMembership({ userId: petugasUser.id, komunitasId: melatiHijau.id, role: 'ANGGOTA', memberCode: 'AGT-MELATI-002' });

  const pengurusUser = await prisma.user.upsert({
    where: { email: 'komunitas@melati.test' },
    update: {},
    create: {
      email: 'komunitas@melati.test',
      name: 'Ibu Wulan Sari',
      phone: '0800-0000-0002',
      passwordHash: hashPassword(resolveSeedPassword('SEED_PENGURUS_PASSWORD')),
      emailVerifiedAt: new Date()
    }
  });
  await prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId: pengurusUser.id, komunitasId: melatiHijau.id, role: 'PENGURUS' } },
    update: {},
    create: { userId: pengurusUser.id, komunitasId: melatiHijau.id, role: 'PENGURUS', memberCode: 'PGR-MELATI-001' }
  });
  await createMembership({ userId: pengurusUser.id, komunitasId: melatiHijau.id, role: 'ANGGOTA', memberCode: 'AGT-MELATI-003' });

  const anggotaUser = await prisma.user.upsert({
    where: { email: 'agus@warga.test' },
    update: {},
    create: {
      email: 'agus@warga.test',
      name: 'Pak Agus Setiawan',
      passwordHash: hashPassword(resolveSeedPassword('SEED_ANGGOTA_PASSWORD')),
      emailVerifiedAt: new Date()
    }
  });
  await prisma.komunitasMembership.upsert({
    where: { userId_komunitasId_role: { userId: anggotaUser.id, komunitasId: melatiHijau.id, role: 'ANGGOTA' } },
    update: {},
    create: { userId: anggotaUser.id, komunitasId: melatiHijau.id, role: 'ANGGOTA', memberCode: 'AGT-MELATI-001', rtRw: 'RT 02' }
  });

  // ---------- Narahubung: derive from the earliest active pengurus ----------
  await linkNarahubung(melatiHijau.id);

  // ---------- TPS Melati's own waste catalog ----------
  for (const item of catalogItems) {
    await prisma.wasteCatalogItem.upsert({
      where: { komunitasId_sku: { komunitasId: melatiHijau.id, sku: item.sku } },
      update: {},
      create: {
        komunitasId: melatiHijau.id,
        sku: item.sku,
        name: item.name,
        category: item.category,
        uom: item.uom,
        exampleHints: item.exampleHints,
        currentPrice: item.currentPrice,
        status: item.currentPrice === null ? 'PENDING' : 'ACTIVE',
        sourceRef: 'Daftar Harga BSB v3.2'
      }
    });
  }

  // ---------- Platform reference catalog (komunitasId = null) ----------
  // The template a komunitas's own catalog is seeded from when it enables a waste facility
  // (see WasteCatalogService.syncCatalogWithFacilities). Superset of the per-komunitas list
  // above, plus Organik, Seng/Kawat and Elektronik so every mapped category has something to copy.
  const referenceCatalogItems: typeof catalogItems = [
    ...catalogItems,
    { sku: 'O-01', name: 'Kompos matang / curah', category: 'ORGANIK', uom: 'KG', exampleHints: 'Hasil pengomposan diayak, siap pakai', currentPrice: 1500 },
    { sku: 'O-02', name: 'Sampah organik basah', category: 'ORGANIK', uom: 'KG', exampleHints: 'Sisa sayur & buah dapur, belum dikomposkan', currentPrice: 300 },
    { sku: 'S-01', name: 'Seng bekas', category: 'SENG_KAWAT', uom: 'KG', exampleHints: 'Lembaran seng atap, talang', currentPrice: 2000 },
    { sku: 'S-02', name: 'Kawat / kabel campur', category: 'SENG_KAWAT', uom: 'KG', exampleHints: 'Kawat bendrat, kabel berselubung', currentPrice: 8000 },
    { sku: 'E-01', name: 'Rongsok elektronik campur', category: 'ELEKTRONIK', uom: 'KG', exampleHints: 'Remote, charger, kabel, mainan elektronik', currentPrice: 2500 },
    { sku: 'E-02', name: 'PCB / papan sirkuit', category: 'ELEKTRONIK', uom: 'KG', exampleHints: 'Motherboard, papan PCB tanpa casing', currentPrice: 15000 },
    { sku: 'E-03', name: 'Perangkat elektronik utuh', category: 'ELEKTRONIK', uom: 'PCS', exampleHints: 'HP rusak, radio, kipas kecil — harga per unit menyusul', currentPrice: null }
  ];

  for (const item of referenceCatalogItems) {
    const exists = await prisma.wasteCatalogItem.findFirst({ where: { komunitasId: null, sku: item.sku } });
    if (exists) continue;
    await prisma.wasteCatalogItem.create({
      data: {
        komunitasId: null,
        sku: item.sku,
        name: item.name,
        category: item.category,
        uom: item.uom,
        exampleHints: item.exampleHints,
        currentPrice: item.currentPrice,
        status: item.currentPrice === null ? 'PENDING' : 'ACTIVE',
        sourceRef: 'Daftar Harga BSB v3.2'
      }
    });
  }

  // ---------- Reward catalog ----------
  const rewards: Array<{ name: string; category: RewardCategory; costPoints: number; provider: string; isFeatured?: boolean }> = [
    { name: 'Voucher Indomaret Rp 25rb', category: 'VOUCHER', costPoints: 2500, provider: 'Indomaret · seluruh outlet', isFeatured: true },
    { name: 'Tiket Workshop Kompos', category: 'EVENT', costPoints: 800, provider: 'Green Community' },
    { name: 'Pulsa Rp 10.000', category: 'PULSA', costPoints: 1000, provider: 'Semua operator' },
    { name: 'Beras 5kg', category: 'SEMBAKO', costPoints: 3000, provider: 'Koperasi Komunitas' }
  ];
  for (const reward of rewards) {
    const existing = await prisma.rewardCatalogItem.findFirst({ where: { name: reward.name } });
    if (!existing) {
      await prisma.rewardCatalogItem.create({ data: reward });
    }
  }

  // ---------- Knowledge hub + events ----------
  await prisma.knowledgeArticle.upsert({
    where: { slug: 'panduan-memilah-sampah' },
    update: {},
    create: {
      title: 'Panduan Memilah Sampah dari Rumah',
      slug: 'panduan-memilah-sampah',
      body: 'Panduan singkat memilah sampah organik, anorganik, dan B3 sebelum disetor ke posko komunitas.',
      tags: ['panduan', 'pemilahan'],
      isPublished: true,
      publishedAt: new Date()
    }
  });

  const events: Array<{
    id: string;
    title: string;
    description: string;
    location: string;
    startsAt: string;
    endsAt?: string;
    pointsReward: number;
    capacity: number;
  }> = [
    {
      id: 'seed-event-bank-sampah-fair',
      title: 'Bank Sampah Fair Kota Bandung 2026',
      description: 'Pameran dan bazar tahunan bank sampah se-Kota Bandung, lomba antar komunitas, dan penukaran poin langsung.',
      location: 'Lapangan Tegallega, Bandung',
      startsAt: '2026-08-15T08:00:00+07:00',
      endsAt: '2026-08-15T14:00:00+07:00',
      pointsReward: 150,
      capacity: 200
    },
    {
      id: 'seed-event-lomba-kreasi',
      title: 'Lomba Kreasi dari Sampah Anorganik',
      description: 'Kompetisi antar anggota membuat karya kreatif dari sampah anorganik, terbuka untuk seluruh keluarga.',
      location: 'Balai RW 02 Antapani',
      startsAt: '2026-09-10T13:00:00+07:00',
      pointsReward: 100,
      capacity: 50
    }
  ];

  for (const event of events) {
    await prisma.event.upsert({
      where: { id: event.id },
      update: {},
      create: {
        id: event.id,
        title: event.title,
        description: event.description,
        location: event.location,
        startsAt: new Date(event.startsAt),
        endsAt: event.endsAt ? new Date(event.endsAt) : null,
        pointsReward: event.pointsReward,
        capacity: event.capacity
      }
    });
  }

  console.log('Essential seed complete.');
  console.log(
    'Accounts: admin@rumahpilah.test, petugas@melati.test, komunitas@melati.test, agus@warga.test. ' +
      'Passwords come from SEED_ADMIN_PASSWORD / SEED_PETUGAS_PASSWORD / SEED_PENGURUS_PASSWORD / SEED_ANGGOTA_PASSWORD ' +
      'if set, otherwise a random value was generated for this run (not logged).'
  );
  console.log('Demo/QA data (extra komunitas, sample transactions, points): run `pnpm db:seed:demo`.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
