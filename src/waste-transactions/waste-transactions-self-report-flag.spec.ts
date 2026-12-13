/**
 * Keputusan tim No. 33 & 58 (memperbarui B29): Lapor Mandiri dinyalakan secara bawaan (`komunitas.selfReportEnabled = true`),
 * dan tiap pengurus komunitas dapat mematikannya. Saat dimatikan di komunitasnya, membuat/mengedit laporan mandiri ditolak 403
 * tanpa menulis data; membatalkan laporan sendiri yang menunggu tetap boleh. Saat menyala, laporan warga tersimpan berstatus
 * SUBMITTED (tetap dicek petugas/pengurus sebelum sah). Variabel env `SELF_REPORT_ENABLED=false` mematikan semua komunitas.
 * Jalankan: pnpm exec tsx --test src/waste-transactions/waste-transactions-self-report-flag.spec.ts
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;
const original = process.env.SELF_REPORT_ENABLED;
const komunitasIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  waste = buildWasteService(prisma);
});
afterEach(() => {
  if (original === undefined) delete process.env.SELF_REPORT_ENABLED;
  else process.env.SELF_REPORT_ENABLED = original;
});
after(async () => {
  await prisma.wasteTransaction.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function scenario(selfReportEnabled?: boolean) {
  const komunitas = await makeKomunitas(prisma);
  if (selfReportEnabled !== undefined) {
    await prisma.komunitas.update({ where: { id: komunitas.id }, data: { selfReportEnabled } });
  }
  komunitasIds.push(komunitas.id);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  return { komunitas, anggota, petugas, item, anggotaAuth };
}

const body = (s: Awaited<ReturnType<typeof scenario>>, qty = 1) =>
  ({
    komunitasId: s.komunitas.id,
    totalWeightKg: qty,
    lines: [{ catalogItemId: s.item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty, uom: 'KG', unitPrice: 3000 }]
  }) as never;

const isDisabled403 = (e: { status?: number; message?: string }) => e.status === 403 && /Lapor mandiri/i.test(e.message ?? '');
const countFor = (komunitasId: string) => prisma.wasteTransaction.count({ where: { komunitasId } });

async function pendingSelfReport(s: Awaited<ReturnType<typeof scenario>>) {
  const d = await makeDepositWithLines(prisma, {
    komunitasId: s.komunitas.id,
    petugasMembershipId: s.petugas.id,
    anggotaMembershipId: s.anggota.id,
    lines: [{ catalogItemId: s.item.id, qty: 1, unitPrice: 3000 }]
  });
  await prisma.wasteTransaction.update({ where: { id: d.id }, data: { selfReported: true } });
  return d;
}

describe('Keputusan No. 33/58: sakelar lapor mandiri per komunitas', () => {
  it('bawaan_komunitas_menyala_laporan_dibuat_berstatus_SUBMITTED_menunggu_cek', async () => {
    delete process.env.SELF_REPORT_ENABLED;
    const s = await scenario();
    assert.equal(s.komunitas.selfReportEnabled, true, 'komunitas baru bawaan selfReportEnabled = true');
    const res = await waste.service.createSelfReport(body(s), s.anggotaAuth);
    trackDeposit(res.id);
    assert.equal(res.status, 'SUBMITTED');
    assert.equal(res.pointsAwarded, 0);
  });

  it('saat_pengurus_mematikan_buat_laporan_mandiri_ditolak_403_tanpa_menulis', async () => {
    delete process.env.SELF_REPORT_ENABLED;
    const s = await scenario(false);
    await assert.rejects(waste.service.createSelfReport(body(s), s.anggotaAuth), isDisabled403);
    assert.equal(await countFor(s.komunitas.id), 0);
  });

  it('saat_komunitas_mati_edit_laporan_mandiri_ditolak_403_dan_isi_tidak_berubah', async () => {
    delete process.env.SELF_REPORT_ENABLED;
    const s = await scenario(false);
    const d = await pendingSelfReport(s);
    await assert.rejects(waste.service.updateSelfReport(d.id, body(s, 5), s.anggotaAuth), isDisabled403);
    const after = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } });
    assert.equal(Number(after.totalWeightKg), 1);
  });

  it('saat_komunitas_mati_batalkan_laporan_sendiri_yang_menunggu_tetap_boleh', async () => {
    delete process.env.SELF_REPORT_ENABLED;
    const s = await scenario(false);
    const d = await pendingSelfReport(s);
    await waste.service.remove(d.id, s.anggotaAuth);
    assert.equal(await prisma.wasteTransaction.count({ where: { id: d.id, deletedAt: null } }), 0);
  });

  it('sakelar_darurat_env_false_mematikan_meski_komunitas_menyala', async () => {
    process.env.SELF_REPORT_ENABLED = 'false';
    const s = await scenario(true);
    await assert.rejects(waste.service.createSelfReport(body(s), s.anggotaAuth), isDisabled403);
    assert.equal(await countFor(s.komunitas.id), 0);
  });
});
