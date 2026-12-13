/**
 * Tes koreksi bertingkat: Petugas mengajukan, Pengurus memutuskan. Berjalan di rumahpilah_test; data dibuat dan dibersihkan sendiri.
 * Jalankan: pnpm run test:koreksi-bertingkat (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints, PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { MSG_KOREKSI_POIN_MINUS } from '../waste-transactions/koreksi-pesan';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { CorrectionRequestsService } from './correction-requests.service';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;
let svc: CorrectionRequestsService;
let notes: { userId: string; title: string }[];
const requestIds: string[] = [];

async function scenario() {
  const komunitas = await makeKomunitas(prisma, 0);
  const mk = async (role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') => {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, komunitas.id, role);
    return { u, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId: komunitas.id, role }]) };
  };
  const anggota = await mk('ANGGOTA');
  const pengurus = await mk('PENGURUS');
  const petugas = await mk('PETUGAS');
  const petugas2 = await mk('PETUGAS');
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const verified = async (qty = 2) => {
    const d = await makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.m.id,
      anggotaMembershipId: anggota.m.id,
      status: 'SUBMITTED',
      lines: [{ catalogItemId: itemA.id, qty, unitPrice: 14300 }]
    });
    await waste.service.updateStatus(d.id, 'VERIFIED', pengurus.auth);
    await waste.settle();
    return d;
  };
  return { komunitas, anggota, pengurus, petugas, petugas2, itemA, itemB, verified };
}
type S = Awaited<ReturnType<typeof scenario>>;

const body = (itemId: string, qty: number, unitPrice: number) => ({
  totalWeightKg: qty,
  lines: [{ catalogItemId: itemId, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice }]
});
const ajukan = async (s: S, depositId: string, payload = body(s.itemB.id, 1, 9900), reason = 'Salah timbang') => {
  const r = await svc.create(depositId, { payload: payload as never, reason }, s.petugas.auth);
  requestIds.push(r.id);
  return r;
};
const rejects = (p: Promise<unknown>, cls: new (...a: never[]) => Error, re?: RegExp) =>
  assert.rejects(p, (e: Error) => e instanceof cls && (!re || re.test(e.message)));
const pointRows = (m: string) => prisma.pointsLedgerEntry.findMany({ where: { membershipId: m }, orderBy: { createdAt: 'asc' } });

describe('Koreksi bertingkat', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: true });
    notes = [];
    svc = new CorrectionRequestsService(prisma, waste.service, {
      notify: async (userId: string, _t: string, title: string) => {
        notes.push({ userId, title });
      }
    } as never);
  });
  after(async () => {
    await prisma.wasteTransactionCorrectionRequest.deleteMany({ where: { id: { in: requestIds } } });
    await prisma.auditLog.deleteMany({ where: { entityType: 'WasteTransactionCorrectionRequest', entityId: { in: requestIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('petugas_tidak_bisa_koreksi_langsung_VERIFIED_tetapi_SUBMITTED_boleh', async () => {
    const s = await scenario();
    const d = await s.verified();
    await rejects(waste.service.correctByStaff(d.id, body(s.itemB.id, 1, 9900), s.petugas.auth), ForbiddenException, /Pengurus/);
    const sub = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.m.id,
      anggotaMembershipId: s.anggota.m.id,
      status: 'SUBMITTED',
      lines: [{ catalogItemId: s.itemA.id, qty: 2, unitPrice: 14300 }]
    });
    await waste.service.correctByStaff(sub.id, body(s.itemB.id, 1, 9900), s.petugas.auth);
    assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: sub.id } })).totalValue), 9900);
  });

  it('petugas_bisa_ajukan_dan_pengurus_diberi_notifikasi', async () => {
    const s = await scenario();
    const d = await s.verified();
    notes.length = 0;
    const r = await ajukan(s, d.id);
    assert.equal(r.status, 'PENDING');
    assert.equal(r.requestedBy.id, s.petugas.u.id);
    assert.equal(r.transaction.totalValue, 28600);
    assert.equal(r.transaction.anggotaName !== null, true);
    assert.ok(notes.some((n) => n.userId === s.pengurus.u.id && /Pengajuan koreksi/.test(n.title)));
    assert.equal(await prisma.auditLog.count({ where: { entityId: r.id, action: 'CORRECTION_REQUEST_CREATED' } }), 1);
  });

  it('pengajuan_ganda_409_dan_syarat_pengaju', async () => {
    const s = await scenario();
    const d = await s.verified();
    await ajukan(s, d.id);
    await rejects(svc.create(d.id, { payload: body(s.itemB.id, 1, 9900) as never, reason: 'lagi' }, s.petugas.auth), ConflictException);
    await rejects(svc.create(d.id, { payload: body(s.itemB.id, 1, 9900) as never, reason: 'x' }, s.pengurus.auth), ForbiddenException);
    await rejects(svc.create(d.id, { payload: body(s.itemB.id, 1, 9900) as never, reason: 'x' }, s.anggota.auth), ForbiddenException);
    const sub = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.m.id,
      anggotaMembershipId: s.anggota.m.id,
      status: 'SUBMITTED',
      lines: [{ catalogItemId: s.itemA.id, qty: 1, unitPrice: 14300 }]
    });
    await assert.rejects(
      svc.create(sub.id, { payload: body(s.itemB.id, 1, 9900) as never, reason: 'x' }, s.petugas.auth),
      /sudah diverifikasi/
    );
  });

  it('pengurus_setujui_hasil_sama_dengan_koreksi_langsung', async () => {
    const s1 = await scenario();
    const s2 = await scenario();
    const d1 = await s1.verified();
    const d2 = await s2.verified();
    const payload = body(s1.itemB.id, 1, 9900);
    const r = await ajukan(s1, d1.id, payload);
    notes.length = 0;
    const out = await svc.approve(r.id, s1.pengurus.auth);
    assert.equal(out.status, 'APPROVED');
    assert.equal(out.decidedBy?.id, s1.pengurus.u.id);
    assert.ok(notes.some((n) => n.userId === s1.petugas.u.id && /disetujui/.test(n.title)));
    await waste.service.correctByStaff(d2.id, body(s2.itemB.id, 1, 9900), s2.pengurus.auth);
    const t1 = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d1.id } });
    const t2 = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d2.id } });
    assert.equal(Number(t1.totalValue), Number(t2.totalValue));
    assert.equal(Number(t1.totalWeightKg), Number(t2.totalWeightKg));
    const p1 = await pointRows(s1.anggota.m.id);
    const p2 = await pointRows(s2.anggota.m.id);
    assert.equal(p1.at(-1)?.balanceAfter, p2.at(-1)?.balanceAfter);
    assert.equal(p1.length, p2.length);
    await rejects(svc.approve(r.id, s1.pengurus.auth), ConflictException);
  });

  it('pengaju_tidak_bisa_setujui_sendiri_dan_petugas_tidak_bisa_memutuskan', async () => {
    const s = await scenario();
    const d = await s.verified();
    const r = await ajukan(s, d.id);
    await rejects(svc.approve(r.id, s.petugas.auth), ForbiddenException);
    await rejects(svc.reject(r.id, { note: 'x' }, s.petugas.auth), ForbiddenException);
    // Pengurus yang juga pengaju (dua peran) tetap tidak boleh memutuskan sendiri.
    const dual = authUser(s.petugas.u.id, [
      { membershipId: s.petugas.m.id, komunitasId: s.komunitas.id, role: 'PETUGAS' },
      { membershipId: s.pengurus.m.id, komunitasId: s.komunitas.id, role: 'PENGURUS' }
    ]);
    await rejects(svc.approve(r.id, dual), ForbiddenException, /sendiri/);
    assert.equal((await prisma.wasteTransactionCorrectionRequest.findUniqueOrThrow({ where: { id: r.id } })).status, 'PENDING');
  });

  it('tolak_wajib_catatan_dan_batal_oleh_pengaju', async () => {
    const s = await scenario();
    const d = await s.verified();
    const r = await ajukan(s, d.id);
    await assert.rejects(svc.reject(r.id, { note: '   ' }, s.pengurus.auth), /wajib/);
    notes.length = 0;
    const rej = await svc.reject(r.id, { note: 'Timbangan sudah benar' }, s.pengurus.auth);
    assert.equal(rej.status, 'REJECTED');
    assert.equal(rej.decisionNote, 'Timbangan sudah benar');
    assert.ok(notes.some((n) => n.userId === s.petugas.u.id && /ditolak/.test(n.title)));
    await rejects(svc.cancel(r.id, s.petugas.auth), ConflictException);
    // setelah ditolak boleh mengajukan lagi; batal oleh pengaju saja
    const r2 = await ajukan(s, d.id);
    await rejects(svc.cancel(r2.id, s.petugas2.auth), ForbiddenException);
    await rejects(svc.cancel(r2.id, s.pengurus.auth), ForbiddenException);
    const c = await svc.cancel(r2.id, s.petugas.auth);
    assert.equal(c.status, 'CANCELLED');
    const t = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } });
    assert.equal(Number(t.totalValue), 28600, 'tolak dan batal tidak mengubah setoran');
  });

  it('petugas_lain_tidak_bisa_melihat_dan_daftar_dibatasi', async () => {
    const s = await scenario();
    const d = await s.verified();
    const r = await ajukan(s, d.id);
    await rejects(svc.findOne(r.id, s.petugas2.auth), ForbiddenException);
    await rejects(svc.findOne(r.id, s.anggota.auth), ForbiddenException);
    assert.equal((await svc.findOne(r.id, s.petugas.auth)).id, r.id);
    assert.equal((await svc.findOne(r.id, s.pengurus.auth)).id, r.id);
    assert.equal((await svc.list(s.komunitas.id, {}, s.petugas2.auth)).total, 0);
    assert.equal((await svc.list(s.komunitas.id, {}, s.petugas.auth)).total, 1);
    const all = await svc.list(s.komunitas.id, { status: 'PENDING', page: 1, pageSize: 10 }, s.pengurus.auth);
    assert.equal(all.total, 1);
    assert.equal(all.items[0].requestedBy.name.length > 0, true);
    assert.equal((await svc.list(s.komunitas.id, { status: 'APPROVED' }, s.pengurus.auth)).total, 0);
    // komunitas lain: pengurus komunitas lain tidak punya akses
    const lain = await scenario();
    await rejects(svc.findOne(r.id, lain.pengurus.auth), ForbiddenException);
  });

  it('ajukan_ditolak_bila_poin_jadi_minus_dan_setujui_gagal_tetap_PENDING', async () => {
    const s = await scenario();
    const rules = await new PointRulesService(prisma).get();
    const d = await s.verified(2);
    const turun = body(s.itemB.id, 1, 9900);
    const r = await ajukan(s, d.id, turun); // sah saat diajukan
    // Anggota menukar poin sampai koreksi menurun akan membuat saldo minus.
    await new PointsWalletService(prisma).deductPoints(s.anggota.m.id, depositPoints(2, rules), 'uji tukar poin');
    await assert.rejects(svc.approve(r.id, s.pengurus.auth), (e: Error) => e.message === MSG_KOREKSI_POIN_MINUS);
    const after = await prisma.wasteTransactionCorrectionRequest.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(after.status, 'PENDING');
    assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalValue), 28600);
    // Pengajuan baru saat sudah minus ditolak sejak pratinjau, pesan jelas.
    await svc.cancel(r.id, s.petugas.auth);
    await assert.rejects(
      svc.create(d.id, { payload: turun as never, reason: 'x' }, s.petugas.auth),
      (e: Error) => e.message === MSG_KOREKSI_POIN_MINUS
    );
  });
});
