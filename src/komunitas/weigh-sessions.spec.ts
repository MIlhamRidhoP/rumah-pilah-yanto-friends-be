/**
 * PDF Ilham 6.5 (F1): Rekap sesi timbang per tanggal timbang (WIB) dan tanda "sudah dicek" pengurus.
 * Berjalan di rumahpilah_test. Jalankan: pnpm exec tsx --test src/komunitas/weigh-sessions.spec.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { WeighSessionsService } from './weigh-sessions.service';

let prisma: PrismaService;
let service: WeighSessionsService;
const komunitasIds: string[] = [];
const txIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  service = new WeighSessionsService(prisma);
});

after(async () => {
  if (txIds.length > 0) {
    await prisma.auditLog.deleteMany({ where: { entityId: { in: txIds } } });
    await prisma.wasteTransaction.deleteMany({ where: { id: { in: txIds } } });
  }
  if (komunitasIds.length > 0) {
    const checks = await prisma.weighSessionCheck.findMany({ where: { komunitasId: { in: komunitasIds } }, select: { id: true } });
    if (checks.length > 0) {
      await prisma.auditLog.deleteMany({ where: { entityType: 'WeighSessionCheck', entityId: { in: checks.map((c) => c.id) } } });
    }
    await prisma.weighSessionCheck.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  }
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function setupWorld() {
  const k1 = await makeKomunitas(prisma);
  const k2 = await makeKomunitas(prisma);
  komunitasIds.push(k1.id, k2.id);

  const uPengurus1 = await makeUser(prisma);
  const uPetugas1 = await makeUser(prisma);
  const uAnggota1 = await makeUser(prisma);
  const uAnggota2 = await makeUser(prisma);
  const uPengurus2 = await makeUser(prisma);
  const uAdmin = await makeUser(prisma);

  const mPengurus1 = await makeMembership(prisma, uPengurus1.id, k1.id, 'PENGURUS');
  const mPetugas1 = await makeMembership(prisma, uPetugas1.id, k1.id, 'PETUGAS');
  const mAnggota1 = await makeMembership(prisma, uAnggota1.id, k1.id, 'ANGGOTA');
  const mAnggota2 = await makeMembership(prisma, uAnggota2.id, k1.id, 'ANGGOTA');
  const mPengurus2 = await makeMembership(prisma, uPengurus2.id, k2.id, 'PENGURUS');

  const itemP = await prisma.wasteCatalogItem.create({
    data: {
      komunitasId: k1.id,
      sku: `P-${randomUUID().slice(0, 4)}`,
      name: 'Botol PET',
      category: 'PLASTIK',
      uom: 'KG',
      currentPrice: 5000
    }
  });
  const itemG = await prisma.wasteCatalogItem.create({
    data: {
      komunitasId: k1.id,
      sku: `G-${randomUUID().slice(0, 4)}`,
      name: 'Galon Utuh',
      category: 'PLASTIK',
      uom: 'PCS',
      currentPrice: 3000
    }
  });

  return {
    k1,
    k2,
    itemP,
    itemG,
    uPengurus1,
    uPetugas1,
    uAnggota1,
    uAnggota2,
    mPengurus1,
    mPetugas1,
    mAnggota1,
    mAnggota2,
    pengurus1: authUser(uPengurus1.id, [{ membershipId: mPengurus1.id, komunitasId: k1.id, role: 'PENGURUS' }]),
    petugas1: authUser(uPetugas1.id, [{ membershipId: mPetugas1.id, komunitasId: k1.id, role: 'PETUGAS' }]),
    anggota1: authUser(uAnggota1.id, [{ membershipId: mAnggota1.id, komunitasId: k1.id, role: 'ANGGOTA' }]),
    pengurus2: authUser(uPengurus2.id, [{ membershipId: mPengurus2.id, komunitasId: k2.id, role: 'PENGURUS' }]),
    admin: authUser(uAdmin.id, [], 'SUPER_ADMIN')
  };
}

describe('F1 (6.5): Rekap sesi timbang', () => {
  it('mengelompokkan_setoran_berdasarkan_tanggal_WIB_hanya_SUBMITTED_dan_VERIFIED_tidak_dihapus', async () => {
    const w = await setupWorld();
    // 2026-11-10 23:30 WIB = 2026-11-10T16:30:00Z (tetap tanggal 10 di WIB)
    // 2026-11-11 00:30 WIB = 2026-11-10T17:30:00Z (sudah tanggal 11 di WIB!)
    const tx1 = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        recordedByMembershipId: w.mPetugas1.id,
        anggotaMembershipId: w.mAnggota1.id,
        wasteType: 'PLASTIK',
        status: 'VERIFIED',
        totalWeightKg: 2.5,
        totalValue: 15500,
        weighedAt: new Date('2026-11-10T16:30:00.000Z'),
        metadata: { recordedByUserId: w.uPetugas1.id },
        lines: {
          create: [
            {
              catalogItemId: w.itemP.id,
              material: w.itemP.name,
              wasteType: 'PLASTIK',
              qty: 2.5,
              uom: 'KG',
              unitPrice: 5000,
              subtotal: 12500
            },
            { catalogItemId: w.itemG.id, material: w.itemG.name, wasteType: 'PLASTIK', qty: 1, uom: 'PCS', unitPrice: 3000, subtotal: 3000 }
          ]
        }
      }
    });
    const tx2 = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        recordedByMembershipId: w.mPengurus1.id,
        anggotaMembershipId: w.mAnggota2.id,
        wasteType: 'PLASTIK',
        status: 'SUBMITTED',
        totalWeightKg: 1.5,
        totalValue: 7500,
        weighedAt: new Date('2026-11-10T03:00:00.000Z'), // 10:00 WIB tanggal 10
        metadata: { recordedByUserId: w.uPengurus1.id },
        lines: {
          create: [
            {
              catalogItemId: w.itemP.id,
              material: w.itemP.name,
              wasteType: 'PLASTIK',
              qty: 1.5,
              uom: 'KG',
              unitPrice: 5000,
              subtotal: 7500
            }
          ]
        }
      }
    });
    // Tanggal 11 WIB (00:30 WIB)
    const tx3 = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        recordedByMembershipId: w.mPetugas1.id,
        anggotaMembershipId: w.mAnggota1.id,
        wasteType: 'PLASTIK',
        status: 'VERIFIED',
        totalWeightKg: 3,
        totalValue: 15000,
        weighedAt: new Date('2026-11-10T17:30:00.000Z'),
        lines: {
          create: [
            { catalogItemId: w.itemP.id, material: w.itemP.name, wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 5000, subtotal: 15000 }
          ]
        }
      }
    });
    // Ditolak & soft-deleted: TIDAK boleh masuk rekap
    const txRejected = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        anggotaMembershipId: w.mAnggota1.id,
        wasteType: 'PLASTIK',
        status: 'REJECTED',
        totalWeightKg: 99,
        totalValue: 999999,
        weighedAt: new Date('2026-11-10T05:00:00.000Z'),
        lines: {
          create: [
            {
              catalogItemId: w.itemP.id,
              material: w.itemP.name,
              wasteType: 'PLASTIK',
              qty: 99,
              uom: 'KG',
              unitPrice: 5000,
              subtotal: 999999
            }
          ]
        }
      }
    });
    const txDeleted = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        anggotaMembershipId: w.mAnggota1.id,
        wasteType: 'PLASTIK',
        status: 'VERIFIED',
        deletedAt: new Date(),
        totalWeightKg: 88,
        totalValue: 888888,
        weighedAt: new Date('2026-11-10T05:00:00.000Z'),
        lines: {
          create: [
            {
              catalogItemId: w.itemP.id,
              material: w.itemP.name,
              wasteType: 'PLASTIK',
              qty: 88,
              uom: 'KG',
              unitPrice: 5000,
              subtotal: 888888
            }
          ]
        }
      }
    });
    txIds.push(tx1.id, tx2.id, tx3.id, txRejected.id, txDeleted.id);

    await prisma.auditLog.create({
      data: {
        actorId: w.uPengurus1.id,
        action: 'WASTE_TRANSACTION_STATUS_CHANGED',
        entityType: 'WasteTransaction',
        entityId: tx1.id,
        diff: { from: 'SUBMITTED', to: 'VERIFIED', reason: null }
      }
    });

    const list = (await service.listSessions(w.k1.id, { from: '2026-11-01', to: '2026-11-30' }, w.pengurus1)) as {
      items: Array<{
        date: string;
        memberCount: number;
        transactionCount: number;
        submittedCount: number;
        verifiedCount: number;
        totalWeightKg: number;
        totalPcs: number;
        totalValue: number;
        checked: boolean;
      }>;
    };
    assert.equal(list.items.length, 2, 'tepat 2 sesi (2026-11-11 dan 2026-11-10)');
    assert.equal(list.items[0].date, '2026-11-11');
    assert.equal(list.items[0].totalWeightKg, 3);
    assert.equal(list.items[1].date, '2026-11-10');
    assert.equal(list.items[1].memberCount, 2);
    assert.equal(list.items[1].transactionCount, 2);
    assert.equal(list.items[1].verifiedCount, 1);
    assert.equal(list.items[1].submittedCount, 1);
    // Tahap 4: angka utama hanya setoran VERIFIED (yang SUBMITTED masuk pending).
    assert.equal(list.items[1].totalWeightKg, 2.5);
    assert.equal(list.items[1].totalPcs, 1);
    assert.equal(list.items[1].totalValue, 15500);
    assert.equal(list.items[1].checked, false);

    // Filter tanggal tunggal
    const only10 = (await service.listSessions(w.k1.id, { from: '2026-11-10', to: '2026-11-10' }, w.petugas1)) as {
      items: Array<{ date: string }>;
    };
    assert.deepEqual(
      only10.items.map((i) => i.date),
      ['2026-11-10']
    );

    // Detail sesi tanggal 10: per anggota, per kode, pencatat & verifikator
    const detail = (await service.getSessionDetail(w.k1.id, '2026-11-10', w.pengurus1)) as {
      date: string;
      members: Array<{
        anggotaMembershipId: string;
        totalWeightKg: number;
        totalPcs: number;
        totalValue: number;
        items: Array<{ sku: string }>;
      }>;
      byCode: Array<{ sku: string; qty: number; uom: string; value: number }>;
      recorders: string[];
      verifiers: string[];
    };
    assert.equal(detail.date, '2026-11-10');
    assert.equal(detail.members.length, 2);
    assert.equal(detail.byCode.length, 2);
    const byP = detail.byCode.find((c) => c.sku === w.itemP.sku);
    assert.equal(byP?.qty, 2.5);
    assert.equal(byP?.value, 12500);
    assert.ok(detail.recorders.includes(w.uPetugas1.name));
    assert.ok(detail.verifiers.includes(w.uPengurus1.name));
  });

  it('tandai_dicek_catat_audit_deteksi_berubah_setelah_dicek_dan_bisa_dibatalkan', async () => {
    const w = await setupWorld();
    const tx = await prisma.wasteTransaction.create({
      data: {
        komunitasId: w.k1.id,
        petugasMembershipId: w.mPetugas1.id,
        anggotaMembershipId: w.mAnggota1.id,
        wasteType: 'PLASTIK',
        status: 'VERIFIED',
        totalWeightKg: 2,
        totalValue: 10000,
        weighedAt: new Date('2026-11-12T04:00:00.000Z'),
        lines: {
          create: [
            { catalogItemId: w.itemP.id, material: w.itemP.name, wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 5000, subtotal: 10000 }
          ]
        }
      }
    });
    txIds.push(tx.id);

    const marked = (await service.markChecked(w.k1.id, '2026-11-12', w.pengurus1)) as {
      checked: boolean;
      checkedAt: string;
      checkedByName: string;
      changedAfterCheck: boolean;
    };
    assert.equal(marked.checked, true);
    assert.equal(marked.changedAfterCheck, false);
    assert.equal(marked.checkedByName, w.uPengurus1.name);

    const checkAudit = await prisma.auditLog.findMany({ where: { actorId: w.uPengurus1.id, action: 'WEIGH_SESSION_CHECKED' } });
    assert.ok(checkAudit.length >= 1, 'harus menulis AuditLog WEIGH_SESSION_CHECKED');

    // Simulasikan setoran berubah/koreksi setelah sesi ditandai dicek
    await prisma.wasteTransaction.update({
      where: { id: tx.id },
      data: { totalWeightKg: 2.5, updatedAt: new Date(Date.now() + 5000) }
    });
    const afterEdit = (await service.getSessionDetail(w.k1.id, '2026-11-12', w.pengurus1)) as {
      check: { checked: boolean; changedAfterCheck: boolean };
    };
    assert.equal(afterEdit.check.checked, true);
    assert.equal(afterEdit.check.changedAfterCheck, true, 'harus menandai berubah setelah dicek');

    // Batalkan tanda dicek
    const unmarked = (await service.unmarkChecked(w.k1.id, '2026-11-12', w.pengurus1)) as { checked: boolean };
    assert.equal(unmarked.checked, false);
    const uncheckAudit = await prisma.auditLog.findMany({ where: { actorId: w.uPengurus1.id, action: 'WEIGH_SESSION_UNCHECKED' } });
    assert.ok(uncheckAudit.length >= 1, 'harus menulis AuditLog WEIGH_SESSION_UNCHECKED');
  });

  it('akses_pengurus_dan_admin_penuh_petugas_baca_saja_anggota_dan_komunitas_lain_403', async () => {
    const w = await setupWorld();
    // Anggota & pengurus komunitas lain ditolak baca dan tulis
    for (const who of [w.anggota1, w.pengurus2]) {
      await assert.rejects(service.listSessions(w.k1.id, {}, who), ForbiddenException);
      await assert.rejects(service.getSessionDetail(w.k1.id, '2026-11-12', who), ForbiddenException);
      await assert.rejects(service.markChecked(w.k1.id, '2026-11-12', who), ForbiddenException);
      await assert.rejects(service.unmarkChecked(w.k1.id, '2026-11-12', who), ForbiddenException);
    }
    // Petugas boleh baca; sesi kosong boleh ditandai (empat-mata diuji terpisah)
    await service.listSessions(w.k1.id, {}, w.petugas1);
    await service.getSessionDetail(w.k1.id, '2026-11-12', w.petugas1);
    // Admin global boleh baca dan tulis
    await service.listSessions(w.k1.id, {}, w.admin);
    await service.markChecked(w.k1.id, '2026-11-12', w.admin);
    await service.unmarkChecked(w.k1.id, '2026-11-12', w.admin);
    // Format tanggal salah ditolak 400
    await assert.rejects(service.getSessionDetail(w.k1.id, '2026-13-99', w.pengurus1), BadRequestException);
  });

  async function sesi(w: Awaited<ReturnType<typeof setupWorld>>, date: string, recorders: Array<{ m: { id: string }; u: { id: string } }>) {
    for (const r of recorders) {
      const tx = await prisma.wasteTransaction.create({
        data: {
          komunitasId: w.k1.id,
          petugasMembershipId: r.m.id,
          recordedByMembershipId: r.m.id,
          anggotaMembershipId: w.mAnggota1.id,
          wasteType: 'PLASTIK',
          status: 'VERIFIED',
          totalWeightKg: 1,
          totalValue: 5000,
          weighedAt: new Date(`${date}T04:00:00.000Z`),
          metadata: { recordedByUserId: r.u.id },
          lines: {
            create: [
              {
                catalogItemId: w.itemP.id,
                material: w.itemP.name,
                wasteType: 'PLASTIK',
                qty: 1,
                uom: 'KG',
                unitPrice: 5000,
                subtotal: 5000
              }
            ]
          }
        }
      });
      txIds.push(tx.id);
    }
  }

  it('empat_mata_petugas_tidak_boleh_cek_sesi_yang_semuanya_dicatatnya_sendiri', async () => {
    const w = await setupWorld();
    await sesi(w, '2026-11-13', [{ m: w.mPetugas1, u: w.uPetugas1 }]);
    await assert.rejects(service.markChecked(w.k1.id, '2026-11-13', w.petugas1), (e: Error) => {
      assert.ok(e instanceof ForbiddenException);
      assert.match(e.message, /catat sendiri/);
      return true;
    });
    assert.equal(await prisma.weighSessionCheck.count({ where: { komunitasId: w.k1.id } }), 0);
    const ok = (await service.markChecked(w.k1.id, '2026-11-13', w.pengurus1)) as { checked: boolean };
    assert.equal(ok.checked, true);
  });

  it('petugas_boleh_cek_bila_ada_setoran_orang_lain_audit_tercatat_dan_unmark_hanya_miliknya', async () => {
    const w = await setupWorld();
    await sesi(w, '2026-11-14', [
      { m: w.mPetugas1, u: w.uPetugas1 },
      { m: w.mPengurus1, u: w.uPengurus1 }
    ]);
    const marked = (await service.markChecked(w.k1.id, '2026-11-14', w.petugas1)) as { checked: boolean; checkedByName: string };
    assert.equal(marked.checked, true);
    assert.equal(marked.checkedByName, w.uPetugas1.name);
    const logs = await prisma.auditLog.findMany({
      where: { actorId: w.uPetugas1.id, action: 'WEIGH_SESSION_CHECKED', komunitasId: w.k1.id }
    });
    assert.equal(logs.length, 1);

    const uLain = await makeUser(prisma);
    const mLain = await makeMembership(prisma, uLain.id, w.k1.id, 'PETUGAS');
    const petugasLain = authUser(uLain.id, [{ membershipId: mLain.id, komunitasId: w.k1.id, role: 'PETUGAS' }]);
    await assert.rejects(service.unmarkChecked(w.k1.id, '2026-11-14', petugasLain), (e: Error) => {
      assert.ok(e instanceof ForbiddenException);
      assert.match(e.message, /buatannya sendiri/);
      return true;
    });
    assert.equal(await prisma.weighSessionCheck.count({ where: { komunitasId: w.k1.id } }), 1);

    const un = (await service.unmarkChecked(w.k1.id, '2026-11-14', w.petugas1)) as { checked: boolean };
    assert.equal(un.checked, false);
    const ulogs = await prisma.auditLog.findMany({
      where: { actorId: w.uPetugas1.id, action: 'WEIGH_SESSION_UNCHECKED', komunitasId: w.k1.id }
    });
    assert.equal(ulogs.length, 1);

    await service.markChecked(w.k1.id, '2026-11-14', w.petugas1);
    const un2 = (await service.unmarkChecked(w.k1.id, '2026-11-14', w.pengurus1)) as { checked: boolean };
    assert.equal(un2.checked, false);
  });
});
