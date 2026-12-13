/**
 * Demo / QA seed — NOT for production. Run explicitly, only on local or staging:
 *   pnpm --filter @green-community/database run seed:demo   (or: pnpm db:seed:demo)
 *
 * Assumes the essential seed (`seed.ts`) has already run — it builds on the
 * `melati-hijau` komunitas and its core accounts. Adds:
 *   - 4 extra komunitas (Sumber Hidup, Cibaduyut Berdaya, Buah Batu Lestari, Sukajadi Bersih)
 *     with pengurus / petugas / anggota accounts (password: SEED_DEMO_PASSWORD, default Demo#2026 outside production)
 *   - a 2nd pengurus for melati-hijau (siti.aminah@melati.test)
 *   - community links from melati-hijau to two of them
 *   - achievement setoran history for the 4 extra komunitas
 *   - one sample Plastik transaction + points-ledger entry in melati-hijau
 *   - one sample event registration
 *   - melati-hijau rewardDisplay=BOTH (so rupiah savings AND points both work), then for the demo anggota (agus@warga.test):
 *     savings ledger (SALDO_AWAL, SETORAN), withdrawal requests (PENDING / APPROVED + PENARIKAN entry / REJECTED),
 *     two reward redemptions (PENDING = waiting pickup, FULFILLED) with matching points-ledger REDEEM rows,
 *     community feed posts (+ likes), market products and one PENDING market order
 *   Ledger rows mimic SavingsService / RewardsService / PointsWalletService (balanceAfter chained, never negative).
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
  resolveDemoPassword
} from './seed-helpers';

const SAVINGS_LOCK_PREFIX = 'savings:'; // sama dengan src/savings/savings-chain.ts
const SAMPLE_TX_NOTE = 'Setoran contoh dari data seed';

/** Satu langkah buku tabungan di bawah advisory lock yang sama dengan SavingsService; saldo tidak boleh minus. */
async function appendSavings(input: {
  membershipId: string;
  type: 'SALDO_AWAL' | 'SETORAN' | 'PENARIKAN';
  amount: number;
  note: string;
  performedByUserId?: string;
  sourceTransactionId?: string;
  idempotencyKey?: string;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SAVINGS_LOCK_PREFIX + input.membershipId})::bigint)`;
    const latest = await tx.savingsLedgerEntry.findFirst({ where: { membershipId: input.membershipId }, orderBy: { seq: 'desc' } });
    const balanceAfter = Math.round((Number(latest?.balanceAfter ?? 0) + input.amount) * 100) / 100;
    if (balanceAfter < 0) throw new Error('Seed demo: saldo tabungan tidak boleh minus');
    return tx.savingsLedgerEntry.create({
      data: {
        membershipId: input.membershipId,
        type: input.type,
        amount: input.amount,
        balanceAfter,
        note: input.note,
        performedByUserId: input.performedByUserId ?? null,
        sourceTransactionId: input.sourceTransactionId ?? null,
        idempotencyKey: input.idempotencyKey ?? null
      }
    });
  });
}

/** Data demo lanjutan di melati-hijau: tabungan, pencairan, penukaran hadiah, feed, pasar. Idempoten (cek ada dulu). */
async function seedMelatiRichDemo(komunitasId: string) {
  const [agus, petugasM, pengurusM] = await Promise.all([
    prisma.komunitasMembership.findUnique({ where: { memberCode: 'AGT-MELATI-001' } }),
    prisma.komunitasMembership.findUnique({ where: { memberCode: 'PTG-MELATI-001' } }),
    prisma.komunitasMembership.findUnique({ where: { memberCode: 'PGR-MELATI-001' } })
  ]);
  if (!agus || !petugasM || !pengurusM) {
    console.log('Lewati data demo lanjutan: akun inti melati-hijau belum lengkap (jalankan db:seed dulu).');
    return;
  }

  // ---------- Tabungan rupiah + pencairan (hanya komunitas bermode rupiah) ----------
  const saldoAwalKey = 'seed-demo:saldo-awal';
  const sudahAda = await prisma.savingsLedgerEntry.findFirst({ where: { membershipId: agus.id, idempotencyKey: saldoAwalKey } });
  if (!sudahAda) {
    // Komunitas lain tetap pada mode POIN bawaan; melati-hijau dibuat BOTH supaya tabungan dan poin sama-sama bisa dicoba.
    await prisma.komunitas.update({ where: { id: komunitasId }, data: { rewardDisplay: 'BOTH' } });
    await prisma.komunitasMembership.update({ where: { id: agus.id }, data: { withdrawExempt: true } });
    await appendSavings({
      membershipId: agus.id,
      type: 'SALDO_AWAL',
      amount: 150000,
      note: 'Saldo awal contoh (data seed)',
      performedByUserId: petugasM.userId,
      idempotencyKey: saldoAwalKey
    });
  }

  const sampleTx = await prisma.wasteTransaction.findFirst({ where: { komunitasId, anggotaMembershipId: agus.id, notes: SAMPLE_TX_NOTE } });
  if (sampleTx) {
    if (sampleTx.status !== 'VERIFIED') {
      await prisma.wasteTransaction.update({ where: { id: sampleTx.id }, data: { status: 'VERIFIED' } });
    }
    const setoran = await prisma.savingsLedgerEntry.findFirst({ where: { membershipId: agus.id, sourceTransactionId: sampleTx.id } });
    if (!setoran) {
      await appendSavings({
        membershipId: agus.id,
        type: 'SETORAN',
        amount: Number(sampleTx.totalValue),
        note: 'Setoran terverifikasi (data seed)',
        performedByUserId: petugasM.userId,
        sourceTransactionId: sampleTx.id
      });
    }
  }

  const wdNote = {
    approved: 'Contoh: pencairan disetujui',
    pending: 'Contoh: pengajuan menunggu',
    rejected: 'Contoh: pengajuan ditolak'
  };
  const wdExists = (note: string) => prisma.savingsWithdrawalRequest.findFirst({ where: { membershipId: agus.id, note } });

  if (!(await wdExists(wdNote.approved))) {
    const processedAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const req = await prisma.savingsWithdrawalRequest.create({
      data: {
        membershipId: agus.id,
        komunitasId,
        amount: 50000,
        status: 'PENDING',
        note: wdNote.approved,
        requestedById: agus.userId,
        createdAt: new Date(processedAt.getTime() - 24 * 60 * 60 * 1000)
      }
    });
    const entry = await appendSavings({
      membershipId: agus.id,
      type: 'PENARIKAN',
      amount: -50000,
      note: wdNote.approved,
      performedByUserId: petugasM.userId,
      idempotencyKey: `wdreq:${req.id}`
    });
    await prisma.savingsWithdrawalRequest.update({
      where: { id: req.id },
      data: { status: 'APPROVED', processedById: petugasM.userId, processedAt, savingsEntryId: entry.id }
    });
  }
  if (!(await wdExists(wdNote.rejected))) {
    await prisma.savingsWithdrawalRequest.create({
      data: {
        membershipId: agus.id,
        komunitasId,
        amount: 30000,
        status: 'REJECTED',
        note: wdNote.rejected,
        requestedById: agus.userId,
        processedById: pengurusM.userId,
        processedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        rejectionReason: 'Contoh alasan: mohon ajukan setelah jadwal pencairan bulanan.'
      }
    });
  }
  if (!(await wdExists(wdNote.pending))) {
    // 40.000 <= saldo tersedia (saldo dikurangi pengajuan menunggu lain), seperti pemeriksaan createWithdrawalRequest.
    await prisma.savingsWithdrawalRequest.create({
      data: { membershipId: agus.id, komunitasId, amount: 40000, status: 'PENDING', note: wdNote.pending, requestedById: agus.userId }
    });
  }

  // ---------- Penukaran hadiah (poin) ----------
  const redemptions = [
    { rewardName: 'Pulsa Rp 10.000', code: 'TKR-DMD2K7', status: 'PENDING' as const },
    { rewardName: 'Tiket Workshop Kompos', code: 'TKR-DMD3K8', status: 'FULFILLED' as const }
  ];
  for (const r of redemptions) {
    if (await prisma.rewardRedemption.findUnique({ where: { code: r.code } })) continue;
    const reward = await prisma.rewardCatalogItem.findFirst({ where: { name: r.rewardName, komunitasId: null } });
    if (!reward) continue;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${agus.id})::bigint)`;
      const latest = await tx.pointsLedgerEntry.findFirst({ where: { membershipId: agus.id }, orderBy: { createdAt: 'desc' } });
      const balance = latest?.balanceAfter ?? 0;
      if (balance < reward.costPoints) return; // seperti deductPoints: poin tidak cukup, lewati (jangan minus)
      const now = new Date();
      const redemption = await tx.rewardRedemption.create({
        data: {
          membershipId: agus.id,
          rewardId: reward.id,
          pointsSpent: reward.costPoints,
          status: r.status,
          code: r.code,
          ...(r.status === 'FULFILLED' ? { fulfilledAt: now, fulfilledById: pengurusM.userId } : {})
        }
      });
      await tx.pointsLedgerEntry.create({
        data: {
          membershipId: agus.id,
          redemptionId: redemption.id,
          type: 'REDEEM',
          points: reward.costPoints,
          balanceAfter: balance - reward.costPoints,
          description: `Tukar poin: ${reward.name}`,
          // Pastikan urut createdAt setelah entri sebelumnya (saldo terbaru dibaca dari createdAt terbaru).
          createdAt: new Date(Math.max(now.getTime(), (latest?.createdAt.getTime() ?? 0) + 1000))
        }
      });
    });
  }

  // ---------- Feed komunitas ----------
  const posts = [
    {
      author: pengurusM.userId,
      postType: 'PENGUMUMAN' as const,
      pinned: true,
      content: 'Jadwal setor sampah: setiap Sabtu pukul 08.00-11.00 di pos Jl. Melati. Mohon pilah dan bersihkan dulu ya.',
      likers: [agus.userId, petugasM.userId]
    },
    {
      author: petugasM.userId,
      postType: 'KABAR_WARGA' as const,
      pinned: false,
      content: 'Terima kasih warga RT 02. Pekan ini terkumpul 38 kg plastik bersih. Tetap semangat!',
      likers: [agus.userId]
    },
    {
      author: agus.userId,
      postType: 'KABAR_WARGA' as const,
      pinned: false,
      content: 'Tanya dong, botol kecap kaca boleh disetor dengan tutupnya atau dilepas dulu?',
      likers: []
    }
  ];
  for (const [i, p] of posts.entries()) {
    let post = await prisma.communityPost.findFirst({ where: { komunitasId, content: p.content } });
    if (!post) {
      post = await prisma.communityPost.create({
        data: {
          komunitasId,
          authorId: p.author,
          content: p.content,
          postType: p.postType,
          likeCount: p.likers.length,
          status: 'APPROVED',
          createdAt: new Date(Date.now() - (posts.length - i) * 6 * 60 * 60 * 1000),
          ...(p.pinned ? { pinnedAt: new Date(), pinnedById: pengurusM.userId } : {})
        }
      });
      for (const userId of p.likers) await prisma.postLike.create({ data: { postId: post.id, userId } });
    }
  }
  const askPost = await prisma.communityPost.findFirst({ where: { komunitasId, content: posts[2].content } });
  if (askPost && !(await prisma.postComment.findFirst({ where: { postId: askPost.id } }))) {
    await prisma.postComment.create({
      data: { postId: askPost.id, authorId: petugasM.userId, content: 'Dilepas dulu tutupnya, botol kaca bening masuk jalur Kaca.' }
    });
  }

  // ---------- Pasar: produk + satu pesanan ----------
  const products = [
    { name: 'Kompos matang', unit: 'kg', price: 8000, stock: 25, category: 'OLAHAN' as const, fromProcessing: true, status: 'ACTIVE' as const, description: 'Kompos dari sisa dapur warga, sudah diayak.' },
    { name: 'Tas belanja dari kain perca', unit: 'buah', price: 25000, stock: 10, category: 'OLAHAN' as const, fromProcessing: true, status: 'ACTIVE' as const, description: 'Dijahit anggota dari kain perca.' },
    { name: 'Botol kaca bening bersih', unit: 'buah', price: 1500, stock: 40, category: 'PILAHAN' as const, fromProcessing: false, status: 'ACTIVE' as const, description: 'Siap pakai ulang, sudah dicuci.' },
    { name: 'Pot dari ecobrick', unit: 'buah', price: 35000, stock: 0, category: 'OLAHAN' as const, fromProcessing: true, status: 'DRAFT' as const, description: 'Masih dalam persiapan.' }
  ];
  const productByName = new Map<string, { id: string; name: string; unit: string; price: number }>();
  for (const p of products) {
    let row = await prisma.marketProduct.findFirst({ where: { komunitasId, name: p.name } });
    if (!row) row = await prisma.marketProduct.create({ data: { komunitasId, ownerType: 'KOMUNITAS', ...p } });
    productByName.set(p.name, { id: row.id, name: row.name, unit: row.unit, price: Number(row.price) });
  }

  const orderKey = 'seed-demo-order-1';
  const orderExists = await prisma.marketOrder.findFirst({ where: { buyerMembershipId: agus.id, idempotencyKey: orderKey } });
  if (!orderExists) {
    const agusUser = await prisma.user.findUniqueOrThrow({ where: { id: agus.userId }, select: { name: true } });
    const items = [
      { product: productByName.get('Kompos matang')!, qty: 2 },
      { product: productByName.get('Tas belanja dari kain perca')!, qty: 1 }
    ];
    const lines = items.map(({ product, qty }) => ({
      productId: product.id,
      productName: product.name,
      unit: product.unit,
      unitPrice: product.price,
      qty,
      subtotal: product.price * qty
    }));
    const total = lines.reduce((sum, l) => sum + l.subtotal, 0);
    const wib = new Date(Date.now() + 7 * 60 * 60 * 1000); // periode YYMM menurut WIB, seperti wibPeriod di MarketOrdersService
    const period = `${String(wib.getUTCFullYear()).slice(2)}${String(wib.getUTCMonth() + 1).padStart(2, '0')}`;
    await prisma.$transaction(async (tx) => {
      const [{ lastSeq }] = await tx.$queryRaw<{ lastSeq: number }[]>`
        INSERT INTO market_order_counters ("komunitasId", "period", "lastSeq") VALUES (${komunitasId}, ${period}, 1)
        ON CONFLICT ("komunitasId", "period") DO UPDATE SET "lastSeq" = market_order_counters."lastSeq" + 1
        RETURNING "lastSeq"`;
      await tx.marketOrder.create({
        data: {
          komunitasId,
          orderNumber: `PSN-${period}-${String(lastSeq).padStart(4, '0')}`,
          buyerMembershipId: agus.id,
          buyerName: agusUser.name,
          note: 'Pesanan contoh dari data seed',
          idempotencyKey: orderKey,
          totalAmount: total,
          status: 'PENDING',
          lines: { create: lines }
        }
      });
    });
  }
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Ditolak: NODE_ENV=production. Seed ini hanya untuk database lokal/uji.');
  }
  console.log('Seeding demo/QA data...');
  const demoPassword = resolveDemoPassword();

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
    contactPhone: '0800-0000-0010'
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
    contactPhone: '0800-0000-0011',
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
    contactPhone: '0800-0000-0012',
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
    contactPhone: '0800-0000-0013',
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
    email: 'siti.aminah@melati.test',
    name: 'Bu Siti Aminah',
    password: demoPassword
  });
  await createMembership({ userId: pengurusUser2.id, komunitasId: melatiHijau.id, role: 'PENGURUS', memberCode: 'PGR-MELATI-HIJAU-002' });
  await createMembership({ userId: pengurusUser2.id, komunitasId: melatiHijau.id, role: 'ANGGOTA', memberCode: 'AGT-MELATI-HIJAU-004' });

  // ---------- Accounts for the extra komunitas (demo password: SEED_DEMO_PASSWORD) ----------
  const sumberHidupPengurus = await createMemberUser({
    email: 'komunitas@sumberhidup.test',
    name: 'Ibu Sumarni Wijaya',
    phone: '0800-0000-0010',
    password: demoPassword
  });
  await createMembership({ userId: sumberHidupPengurus.id, komunitasId: sumberHidup.id, role: 'PENGURUS', memberCode: 'PGR-SUMBERHIDUP-001' });
  await createMembership({ userId: sumberHidupPengurus.id, komunitasId: sumberHidup.id, role: 'ANGGOTA', memberCode: 'AGT-SUMBERHIDUP-002' });
  const sumberHidupPetugas = await createMemberUser({ email: 'petugas@sumberhidup.test', name: 'Joko Prasetyo', password: demoPassword });
  const sumberHidupPetugasM = await createMembership({
    userId: sumberHidupPetugas.id,
    komunitasId: sumberHidup.id,
    role: 'PETUGAS',
    memberCode: 'PTG-SUMBERHIDUP-001'
  });
  await createMembership({ userId: sumberHidupPetugas.id, komunitasId: sumberHidup.id, role: 'ANGGOTA', memberCode: 'AGT-SUMBERHIDUP-003' });
  const sumberHidupAnggota = await createMemberUser({ email: 'anggota@sumberhidup.test', name: 'Yayat Hidayat', password: demoPassword });
  const sumberHidupAnggotaM = await createMembership({
    userId: sumberHidupAnggota.id,
    komunitasId: sumberHidup.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-SUMBERHIDUP-001',
    rtRw: 'RT 05'
  });

  const cibaduyutPengurus = await createMemberUser({
    email: 'komunitas@cibaduyut.test',
    name: 'Bapak Herman Suryadi',
    phone: '0800-0000-0011',
    password: demoPassword
  });
  await createMembership({ userId: cibaduyutPengurus.id, komunitasId: cibaduyut.id, role: 'PENGURUS', memberCode: 'PGR-CIBADUYUT-001' });
  await createMembership({ userId: cibaduyutPengurus.id, komunitasId: cibaduyut.id, role: 'ANGGOTA', memberCode: 'AGT-CIBADUYUT-002' });
  const cibaduyutPetugas = await createMemberUser({ email: 'petugas@cibaduyut.test', name: 'Dedi Kurniawan', password: demoPassword });
  const cibaduyutPetugasM = await createMembership({
    userId: cibaduyutPetugas.id,
    komunitasId: cibaduyut.id,
    role: 'PETUGAS',
    memberCode: 'PTG-CIBADUYUT-001'
  });
  await createMembership({ userId: cibaduyutPetugas.id, komunitasId: cibaduyut.id, role: 'ANGGOTA', memberCode: 'AGT-CIBADUYUT-003' });
  const cibaduyutAnggota = await createMemberUser({ email: 'anggota@cibaduyut.test', name: 'Siti Fatimah', password: demoPassword });
  const cibaduyutAnggotaM = await createMembership({
    userId: cibaduyutAnggota.id,
    komunitasId: cibaduyut.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-CIBADUYUT-001',
    rtRw: 'RT 04'
  });

  const buahBatuPengurus = await createMemberUser({
    email: 'komunitas@buahbatu.test',
    name: 'Ibu Ratna Kurnia',
    phone: '0800-0000-0012',
    password: demoPassword
  });
  await createMembership({ userId: buahBatuPengurus.id, komunitasId: buahBatu.id, role: 'PENGURUS', memberCode: 'PGR-BUAHBATU-001' });
  await createMembership({ userId: buahBatuPengurus.id, komunitasId: buahBatu.id, role: 'ANGGOTA', memberCode: 'AGT-BUAHBATU-002' });
  const buahBatuPetugas = await createMemberUser({ email: 'petugas@buahbatu.test', name: 'Asep Saepudin', password: demoPassword });
  const buahBatuPetugasM = await createMembership({
    userId: buahBatuPetugas.id,
    komunitasId: buahBatu.id,
    role: 'PETUGAS',
    memberCode: 'PTG-BUAHBATU-001'
  });
  await createMembership({ userId: buahBatuPetugas.id, komunitasId: buahBatu.id, role: 'ANGGOTA', memberCode: 'AGT-BUAHBATU-003' });
  const buahBatuAnggota = await createMemberUser({ email: 'anggota@buahbatu.test', name: 'Nining Kusnadi', password: demoPassword });
  const buahBatuAnggotaM = await createMembership({
    userId: buahBatuAnggota.id,
    komunitasId: buahBatu.id,
    role: 'ANGGOTA',
    memberCode: 'AGT-BUAHBATU-001',
    rtRw: 'RT 01'
  });

  const sukajadiPengurus = await createMemberUser({
    email: 'komunitas@sukajadi.test',
    name: 'Bapak Yusuf Ramdani',
    phone: '0800-0000-0013',
    password: demoPassword
  });
  await createMembership({ userId: sukajadiPengurus.id, komunitasId: sukajadi.id, role: 'PENGURUS', memberCode: 'PGR-SUKAJADI-001' });
  await createMembership({ userId: sukajadiPengurus.id, komunitasId: sukajadi.id, role: 'ANGGOTA', memberCode: 'AGT-SUKAJADI-002' });
  const sukajadiPetugas = await createMemberUser({ email: 'petugas@sukajadi.test', name: 'Wawan Setiadi', password: demoPassword });
  const sukajadiPetugasM = await createMembership({
    userId: sukajadiPetugas.id,
    komunitasId: sukajadi.id,
    role: 'PETUGAS',
    memberCode: 'PTG-SUKAJADI-001'
  });
  await createMembership({ userId: sukajadiPetugas.id, komunitasId: sukajadi.id, role: 'ANGGOTA', memberCode: 'AGT-SUKAJADI-003' });
  const sukajadiAnggota = await createMemberUser({ email: 'anggota@sukajadi.test', name: 'Euis Nurhayati', password: demoPassword });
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
          status: 'VERIFIED',
          totalWeightKg: 5.5,
          totalValue: 5.5 * 5200,
          notes: SAMPLE_TX_NOTE,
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

  await seedMelatiRichDemo(melatiHijau.id);

  console.log('Demo seed complete.');
  console.log(
    'Demo accounts (password from SEED_DEMO_PASSWORD, default Demo#2026 outside production): siti.aminah@melati.test; ' +
      'komunitas@sumberhidup.test / petugas@sumberhidup.test / anggota@sumberhidup.test (Sumber Hidup — PENDING); ' +
      'komunitas@cibaduyut.test / petugas@cibaduyut.test / anggota@cibaduyut.test (Cibaduyut Berdaya); ' +
      'komunitas@buahbatu.test / petugas@buahbatu.test / anggota@buahbatu.test (Buah Batu Lestari); ' +
      'komunitas@sukajadi.test / petugas@sukajadi.test / anggota@sukajadi.test (Sukajadi Bersih).'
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
