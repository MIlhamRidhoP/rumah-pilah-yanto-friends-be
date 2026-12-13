/**
 * Demo / QA seed — NOT for production. Run explicitly, only on local or staging:
 *   pnpm --filter @green-community/database run seed:demo   (or: pnpm db:seed:demo)
 *
 * Assumes the essential seed (`seed.ts`) has already run — it builds on the
 * `melati-hijau` komunitas and its core accounts. Adds:
 *   - 4 extra komunitas (Sumber Hidup, Cibaduyut Berdaya, Buah Batu Lestari, Sukajadi Bersih)
 *     with pengurus / petugas / anggota accounts (password: Demo#2026)
 *   - a 2nd pengurus for melati-hijau (siti.aminah@tpsmelati.id)
 *   - community links from melati-hijau to two of them
 *   - achievement setoran history for the 4 extra komunitas
 *   - one sample Plastik transaction + points-ledger entry in melati-hijau
 *   - one sample event registration
 *
 * All upserts / existence-guarded, so it is safe to re-run.
 */
import { WasteFacility } from '@prisma/client';
import {
  prisma,
  createMemberUser,
  createMembership,
  upsertKomunitas,
  seedAchievementTransactions,
  linkNarahubung,
  DEMO_KOMUNITAS_PASSWORD
} from './seed-helpers';

async function main() {
  console.log('Seeding demo/QA data...');

  const melatiHijau = await prisma.komunitas.findUnique({ where: { slug: 'melati-hijau' } });
  if (!melatiHijau) {
    throw new Error('melati-hijau not found — run the essential seed first: pnpm db:seed');
  }

  // ---------- Extra komunitas (with location + facilities) ----------
  const sumberHidup = await upsertKomunitas({
    slug: 'sumber-hidup',
    name: 'Komunitas Sumber Hidup',
    kecamatan: 'Cibeunying Kaler',
    kelurahan: 'Sukaluyu',
    address: 'Jl. Sukajadi No. 45, Cibeunying Kaler, Bandung',
    lat: -6.8951,
    lng: 107.6191,
    facilities: [WasteFacility.PLASTIK, WasteFacility.ORGANIK, WasteFacility.KERTAS],
    verificationStatus: 'PENDING',
    contactName: 'Ibu Sumarni Wijaya',
    contactPhone: '0812-1234-5678'
  });

  const cibaduyut = await upsertKomunitas({
    slug: 'cibaduyut-berdaya',
    name: 'Komunitas Cibaduyut Berdaya',
    kecamatan: 'Bojongloa Kidul',
    kelurahan: 'Cibaduyut',
    address: 'Jl. Cibaduyut Raya No. 88, Bojongloa Kidul, Bandung',
    lat: -6.9509,
    lng: 107.5931,
    facilities: [WasteFacility.PLASTIK, WasteFacility.KERTAS, WasteFacility.BESI, WasteFacility.KACA],
    verificationStatus: 'APPROVED',
    contactName: 'Bapak Herman Suryadi',
    contactPhone: '0813-2233-4455',
    description: 'Bank sampah warga sentra sepatu Cibaduyut, fokus daur ulang plastik dan logam.',
    verifiedAt: new Date()
  });

  const buahBatu = await upsertKomunitas({
    slug: 'buah-batu-lestari',
    name: 'Komunitas Buah Batu Lestari',
    kecamatan: 'Bandung Kidul',
    kelurahan: 'Batununggal',
    address: 'Jl. Buah Batu No. 154, Bandung Kidul, Bandung',
    lat: -6.9464,
    lng: 107.6349,
    facilities: [WasteFacility.ORGANIK, WasteFacility.PLASTIK],
    verificationStatus: 'APPROVED',
    contactName: 'Ibu Ratna Kurnia',
    contactPhone: '0814-5566-7788',
    description: 'Komunitas pengelola sampah organik dan kompos skala RW di kawasan Buah Batu.',
    verifiedAt: new Date()
  });

  const sukajadi = await upsertKomunitas({
    slug: 'sukajadi-bersih',
    name: 'Komunitas Sukajadi Bersih',
    kecamatan: 'Sukajadi',
    kelurahan: 'Sukagalih',
    address: 'Jl. Sukajadi No. 210, Sukajadi, Bandung',
    lat: -6.8847,
    lng: 107.5885,
    facilities: [WasteFacility.PLASTIK, WasteFacility.KERTAS, WasteFacility.ORGANIK],
    verificationStatus: 'APPROVED',
    contactName: 'Bapak Yusuf Ramdani',
    contactPhone: '0815-6677-8899',
    description: 'Bank sampah RW yang aktif mengedukasi warga soal pemilahan sampah rumah tangga.',
    verifiedAt: new Date()
  });

  await prisma.communityLink.upsert({
    where: { komunitasId_linkedKomunitasId: { komunitasId: melatiHijau.id, linkedKomunitasId: sumberHidup.id } },
    update: {},
    create: {
      komunitasId: melatiHijau.id,
      linkedKomunitasId: sumberHidup.id,
      status: 'PENDING',
      specialization: 'Kompos',
      distanceKm: 3.4
    }
  });

  await prisma.communityLink.upsert({
    where: { komunitasId_linkedKomunitasId: { komunitasId: melatiHijau.id, linkedKomunitasId: cibaduyut.id } },
    update: {},
    create: {
      komunitasId: melatiHijau.id,
      linkedKomunitasId: cibaduyut.id,
      status: 'CONNECTED',
      specialization: 'Daur ulang logam & plastik',
      distanceKm: 8.1
    }
  });

  // ---------- A 2nd pengurus for melati-hijau ----------
  const pengurusUser2 = await createMemberUser({
    email: 'siti.aminah@tpsmelati.id',
    name: 'Bu Siti Aminah',
    password: DEMO_KOMUNITAS_PASSWORD
  });
  await createMembership({ userId: pengurusUser2.id, komunitasId: melatiHijau.id, role: 'PENGURUS', memberCode: 'PGR-MELATI-HIJAU-002' });
  await createMembership({ userId: pengurusUser2.id, komunitasId: melatiHijau.id, role: 'ANGGOTA', memberCode: 'AGT-MELATI-HIJAU-004' });

  // ---------- Accounts for the extra komunitas (demo password: Demo#2026) ----------
  const sumberHidupPengurus = await createMemberUser({
    email: 'komunitas@sumberhidup.id',
    name: 'Ibu Sumarni Wijaya',
    phone: '0812-1234-5679',
    password: DEMO_KOMUNITAS_PASSWORD
  });
  await createMembership({ userId: sumberHidupPengurus.id, komunitasId: sumberHidup.id, role: 'PENGURUS', memberCode: 'PGR-SUMBERHIDUP-001' });
  await createMembership({ userId: sumberHidupPengurus.id, komunitasId: sumberHidup.id, role: 'ANGGOTA', memberCode: 'AGT-SUMBERHIDUP-002' });
  const sumberHidupPetugas = await createMemberUser({ email: 'petugas@sumberhidup.id', name: 'Joko Prasetyo', password: DEMO_KOMUNITAS_PASSWORD });
  const sumberHidupPetugasM = await createMembership({
    userId: sumberHidupPetugas.id,
    komunitasId: sumberHidup.id,
    role: 'PETUGAS',
    memberCode: 'PTG-SUMBERHIDUP-001'
  });
  await createMembership({ userId: sumberHidupPetugas.id, komunitasId: sumberHidup.id, role: 'ANGGOTA', memberCode: 'AGT-SUMBERHIDUP-003' });
  const sumberHidupAnggota = await createMemberUser({ email: 'anggota@sumberhidup.id', name: 'Yayat Hidayat', password: DEMO_KOMUNITAS_PASSWORD });
  const sumberHidupAnggotaM = await createMembership({
    userId: sumberHidupAnggota.id,
    komunitasId: sumberHidup.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-SUMBERHIDUP-001',
    rtRw: 'RT 05'
  });

  const cibaduyutPengurus = await createMemberUser({
    email: 'komunitas@cibaduyut.id',
    name: 'Bapak Herman Suryadi',
    phone: '0813-2233-4455',
    password: DEMO_KOMUNITAS_PASSWORD
  });
  await createMembership({ userId: cibaduyutPengurus.id, komunitasId: cibaduyut.id, role: 'PENGURUS', memberCode: 'PGR-CIBADUYUT-001' });
  await createMembership({ userId: cibaduyutPengurus.id, komunitasId: cibaduyut.id, role: 'ANGGOTA', memberCode: 'AGT-CIBADUYUT-002' });
  const cibaduyutPetugas = await createMemberUser({ email: 'petugas@cibaduyut.id', name: 'Dedi Kurniawan', password: DEMO_KOMUNITAS_PASSWORD });
  const cibaduyutPetugasM = await createMembership({
    userId: cibaduyutPetugas.id,
    komunitasId: cibaduyut.id,
    role: 'PETUGAS',
    memberCode: 'PTG-CIBADUYUT-001'
  });
  await createMembership({ userId: cibaduyutPetugas.id, komunitasId: cibaduyut.id, role: 'ANGGOTA', memberCode: 'AGT-CIBADUYUT-003' });
  const cibaduyutAnggota = await createMemberUser({ email: 'anggota@cibaduyut.id', name: 'Siti Fatimah', password: DEMO_KOMUNITAS_PASSWORD });
  const cibaduyutAnggotaM = await createMembership({
    userId: cibaduyutAnggota.id,
    komunitasId: cibaduyut.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-CIBADUYUT-001',
    rtRw: 'RT 04'
  });

  const buahBatuPengurus = await createMemberUser({
    email: 'komunitas@buahbatu.id',
    name: 'Ibu Ratna Kurnia',
    phone: '0814-5566-7788',
    password: DEMO_KOMUNITAS_PASSWORD
  });
  await createMembership({ userId: buahBatuPengurus.id, komunitasId: buahBatu.id, role: 'PENGURUS', memberCode: 'PGR-BUAHBATU-001' });
  await createMembership({ userId: buahBatuPengurus.id, komunitasId: buahBatu.id, role: 'ANGGOTA', memberCode: 'AGT-BUAHBATU-002' });
  const buahBatuPetugas = await createMemberUser({ email: 'petugas@buahbatu.id', name: 'Asep Saepudin', password: DEMO_KOMUNITAS_PASSWORD });
  const buahBatuPetugasM = await createMembership({
    userId: buahBatuPetugas.id,
    komunitasId: buahBatu.id,
    role: 'PETUGAS',
    memberCode: 'PTG-BUAHBATU-001'
  });
  await createMembership({ userId: buahBatuPetugas.id, komunitasId: buahBatu.id, role: 'ANGGOTA', memberCode: 'AGT-BUAHBATU-003' });
  const buahBatuAnggota = await createMemberUser({ email: 'anggota@buahbatu.id', name: 'Nining Kusnadi', password: DEMO_KOMUNITAS_PASSWORD });
  const buahBatuAnggotaM = await createMembership({
    userId: buahBatuAnggota.id,
    komunitasId: buahBatu.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-BUAHBATU-001',
    rtRw: 'RT 01'
  });

  const sukajadiPengurus = await createMemberUser({
    email: 'komunitas@sukajadi.id',
    name: 'Bapak Yusuf Ramdani',
    phone: '0815-6677-8899',
    password: DEMO_KOMUNITAS_PASSWORD
  });
  await createMembership({ userId: sukajadiPengurus.id, komunitasId: sukajadi.id, role: 'PENGURUS', memberCode: 'PGR-SUKAJADI-001' });
  await createMembership({ userId: sukajadiPengurus.id, komunitasId: sukajadi.id, role: 'ANGGOTA', memberCode: 'AGT-SUKAJADI-002' });
  const sukajadiPetugas = await createMemberUser({ email: 'petugas@sukajadi.id', name: 'Wawan Setiadi', password: DEMO_KOMUNITAS_PASSWORD });
  const sukajadiPetugasM = await createMembership({
    userId: sukajadiPetugas.id,
    komunitasId: sukajadi.id,
    role: 'PETUGAS',
    memberCode: 'PTG-SUKAJADI-001'
  });
  await createMembership({ userId: sukajadiPetugas.id, komunitasId: sukajadi.id, role: 'ANGGOTA', memberCode: 'AGT-SUKAJADI-003' });
  const sukajadiAnggota = await createMemberUser({ email: 'anggota@sukajadi.id', name: 'Euis Nurhayati', password: DEMO_KOMUNITAS_PASSWORD });
  const sukajadiAnggotaM = await createMembership({
    userId: sukajadiAnggota.id,
    komunitasId: sukajadi.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-SUKAJADI-001',
    rtRw: 'RT 03'
  });

  // ---------- Waste achievement data (setoran history) for the extra komunitas ----------
  await seedAchievementTransactions(sumberHidup.id, sumberHidupPetugasM.id, sumberHidupAnggotaM.id, [
    { wasteType: 'ORGANIK', totalWeightKg: 25, daysAgo: 50, notes: 'Sampah organik untuk kompos RW' },
    { wasteType: 'PLASTIK', totalWeightKg: 10, daysAgo: 36, notes: 'Botol & gelas plastik warga' },
    { wasteType: 'KERTAS', totalWeightKg: 8, daysAgo: 21, notes: 'Kertas bekas kantor RW' },
    { wasteType: 'ORGANIK', totalWeightKg: 19, daysAgo: 6, notes: 'Setoran kompos mingguan' }
  ]);

  await seedAchievementTransactions(cibaduyut.id, cibaduyutPetugasM.id, cibaduyutAnggotaM.id, [
    { wasteType: 'BESI', totalWeightKg: 22, daysAgo: 55, notes: 'Sisa produksi sepatu (besi)' },
    { wasteType: 'PLASTIK', totalWeightKg: 17, daysAgo: 40, notes: 'Kemasan plastik industri rumahan' },
    { wasteType: 'KERTAS', totalWeightKg: 11, daysAgo: 28, notes: 'Kardus kemasan sepatu' },
    { wasteType: 'KACA', totalWeightKg: 5, daysAgo: 14, notes: 'Botol kaca lem & pewarna' },
    { wasteType: 'BESI', totalWeightKg: 14, daysAgo: 3, notes: 'Setoran besi mingguan' }
  ]);

  await seedAchievementTransactions(buahBatu.id, buahBatuPetugasM.id, buahBatuAnggotaM.id, [
    { wasteType: 'ORGANIK', totalWeightKg: 40, daysAgo: 52, notes: 'Sampah dapur untuk kompos RW' },
    { wasteType: 'CAMPUR', totalWeightKg: 20, daysAgo: 38, notes: 'Sampah campuran belum terpilah' },
    { wasteType: 'PLASTIK', totalWeightKg: 13, daysAgo: 24, notes: 'Botol & kemasan plastik' },
    { wasteType: 'ORGANIK', totalWeightKg: 28, daysAgo: 8, notes: 'Setoran kompos mingguan' }
  ]);

  await seedAchievementTransactions(sukajadi.id, sukajadiPetugasM.id, sukajadiAnggotaM.id, [
    { wasteType: 'PLASTIK', totalWeightKg: 16, daysAgo: 47, notes: 'Botol & gelas plastik warga' },
    { wasteType: 'KERTAS', totalWeightKg: 14, daysAgo: 34, notes: 'Kertas & kardus rumah tangga' },
    { wasteType: 'ORGANIK', totalWeightKg: 21, daysAgo: 19, notes: 'Sampah dapur warga' },
    { wasteType: 'LAIN_LAIN', totalWeightKg: 7, daysAgo: 11, notes: 'Sampah residu terpilah' },
    { wasteType: 'PLASTIK', totalWeightKg: 12.5, daysAgo: 1, notes: 'Setoran mingguan terbaru' }
  ]);

  // ---------- Narahubung for the extra komunitas ----------
  for (const k of [sumberHidup, cibaduyut, buahBatu, sukajadi]) {
    await linkNarahubung(k.id);
  }

  // ---------- Sample waste transaction (Plastik) in melati-hijau ----------
  const petItem = await prisma.wasteCatalogItem.findUnique({
    where: { komunitasId_sku: { komunitasId: melatiHijau.id, sku: 'P-10' } }
  });
  const petugasMembership = await prisma.komunitasMembership.findUnique({ where: { memberCode: 'PTG-MELATI-001' } });
  const anggotaMembership = await prisma.komunitasMembership.findUnique({ where: { memberCode: 'AGT-MELATI-001' } });

  if (petItem && petugasMembership && anggotaMembership) {
    const existingTx = await prisma.wasteTransaction.findFirst({ where: { komunitasId: melatiHijau.id, wasteType: 'PLASTIK' } });
    if (!existingTx) {
      const tx = await prisma.wasteTransaction.create({
        data: {
          komunitasId: melatiHijau.id,
          petugasMembershipId: petugasMembership.id,
          anggotaMembershipId: anggotaMembership.id,
          wasteType: 'PLASTIK',
          totalWeightKg: 5.5,
          totalValue: 5.5 * 5200,
          notes: 'Setoran contoh dari data seed',
          lines: {
            create: [
              { catalogItemId: petItem.id, material: petItem.name, wasteType: 'PLASTIK', qty: 5.5, uom: 'KG', unitPrice: 5200, subtotal: 5.5 * 5200 }
            ]
          }
        }
      });

      const pointsEarned = Math.round(5.5 * 5200 * 0.1); // 10% of value as points (1 pt = Rp 10)
      await prisma.pointsLedgerEntry.create({
        data: {
          membershipId: anggotaMembership.id,
          transactionId: tx.id,
          type: 'EARN',
          points: pointsEarned,
          balanceAfter: pointsEarned,
          description: `Setoran Plastik ${tx.id}`
        }
      });
    }

    // A sample event registration so participant counts aren't all zero.
    await prisma.eventParticipant.upsert({
      where: { eventId_membershipId: { eventId: 'seed-event-bank-sampah-fair', membershipId: anggotaMembership.id } },
      update: {},
      create: { eventId: 'seed-event-bank-sampah-fair', membershipId: anggotaMembership.id }
    });
  }

  console.log('Demo seed complete.');
  console.log(
    'Demo accounts (password: Demo#2026): siti.aminah@tpsmelati.id; ' +
      'komunitas@sumberhidup.id / petugas@sumberhidup.id / anggota@sumberhidup.id (Sumber Hidup — PENDING); ' +
      'komunitas@cibaduyut.id / petugas@cibaduyut.id / anggota@cibaduyut.id (Cibaduyut Berdaya); ' +
      'komunitas@buahbatu.id / petugas@buahbatu.id / anggota@buahbatu.id (Buah Batu Lestari); ' +
      'komunitas@sukajadi.id / petugas@sukajadi.id / anggota@sukajadi.id (Sukajadi Bersih).'
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
