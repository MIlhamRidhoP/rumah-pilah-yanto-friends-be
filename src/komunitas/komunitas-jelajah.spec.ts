/**
 * PWA Anggota 1.0 (Linkage / Jelajah Komunitas): daftar publik komunitas lain. Hanya yang disetujui, aktif, tidak disuspend; komunitas
 * sendiri dikecualikan; tanpa data internal. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:jelajah (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { PrismaService } from '../prisma/prisma.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;
const joinIds: string[] = [];
const ledgerIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
  service = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
});
after(async () => {
  await prisma.komunitasJoinRequest.deleteMany({ where: { id: { in: joinIds } } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { id: { in: ledgerIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

const tag = () => Math.random().toString(36).slice(2, 8);

async function publik(name: string, extra: Record<string, unknown> = {}) {
  const k = await makeKomunitas(prisma);
  return prisma.komunitas.update({
    where: { id: k.id },
    data: { name, verificationStatus: 'APPROVED', kecamatan: 'Cibeunying Kidul', kelurahan: 'Cibeunying', ...extra }
  });
}

async function member(komunitasId: string) {
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, komunitasId, 'ANGGOTA');
  return { u, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role: 'ANGGOTA' }]) };
}

describe('jelajah komunitas', () => {
  it('hanya_komunitas_lain_yang_disetujui_aktif_dan_tidak_disuspend', async () => {
    const t = `Jjj${tag()}`;
    const milik = await publik(`${t} milik`);
    const lain = await publik(`${t} lain`);
    const pending = await publik(`${t} pending`, { verificationStatus: 'PENDING' });
    const suspend = await publik(`${t} suspend`, { suspendedAt: new Date() });
    const dihapus = await publik(`${t} hapus`, { deletedAt: new Date() });
    const saya = await member(milik.id);

    const r = await service.jelajah(saya.auth, { search: t });
    const ids = r.items.map((i) => i.id);
    assert.deepEqual(ids, [lain.id]);
    for (const x of [milik, pending, suspend, dihapus]) assert.ok(!ids.includes(x.id));
    assert.equal(r.total, 1);
  });

  it('hanya_kolom_publik_dan_angka_agregat_tanpa_data_internal', async () => {
    const t = `Kkk${tag()}`;
    const milik = await publik(`${t} milik`);
    const lain = await publik(`${t} lain`, {
      contactName: 'Rahasia Narahubung',
      contactPhone: '081200000000',
      documents: { ktp: 'berkas-rahasia' },
      address: 'Jalan Rahasia 1'
    });
    const warga = await member(lain.id);
    await member(lain.id);
    const entry = await prisma.pointsLedgerEntry.create({
      data: { membershipId: warga.m.id, type: 'EARN', points: 120, balanceAfter: 120, description: 'uji' }
    });
    ledgerIds.push(entry.id);
    const saya = await member(milik.id);

    const r = await service.jelajah(saya.auth, { search: t });
    assert.equal(r.items.length, 1);
    const item = r.items[0];
    assert.deepEqual(Object.keys(item).sort(), [
      'id',
      'joinRequestPending',
      'kecamatan',
      'kelurahan',
      'memberCount',
      'name',
      'photoUrl',
      'totalPoints'
    ]);
    assert.equal(item.memberCount, 2);
    assert.equal(item.totalPoints, 120);
    const json = JSON.stringify(r);
    for (const bocor of ['Rahasia', '081200000000', 'berkas-rahasia']) assert.ok(!json.includes(bocor), `bocor: ${bocor}`);
  });

  it('joinRequestPending_hanya_untuk_permintaan_saya_yang_menunggu', async () => {
    const t = `Lll${tag()}`;
    const milik = await publik(`${t} milik`);
    const a = await publik(`${t} a`);
    const b = await publik(`${t} b`);
    const saya = await member(milik.id);
    const orangLain = await makeUser(prisma);
    const j1 = await prisma.komunitasJoinRequest.create({ data: { userId: saya.u.id, komunitasId: a.id } });
    const j2 = await prisma.komunitasJoinRequest.create({ data: { userId: orangLain.id, komunitasId: b.id } });
    joinIds.push(j1.id, j2.id);
    const r = await service.jelajah(saya.auth, { search: t });
    const by = Object.fromEntries(r.items.map((i) => [i.id, i.joinRequestPending]));
    assert.equal(by[a.id], true);
    assert.equal(by[b.id], false, 'permintaan orang lain tidak bocor');
  });

  it('pencarian_kecamatan_dan_halaman_dibatasi', async () => {
    const t = `Mmm${tag()}`;
    const milik = await publik(`${t} z`);
    for (let i = 0; i < 3; i++) await publik(`${t} k${i}`, { kecamatan: 'Coblong' });
    await publik(`${t} lain`, { kecamatan: 'Antapani', kelurahan: 'Sukapada' });
    const saya = await member(milik.id);

    assert.equal((await service.jelajah(saya.auth, { search: t, kecamatan: 'coblong' })).total, 3);
    assert.equal(
      (await service.jelajah(saya.auth, { search: 'Sukapada' })).items.some((i) => i.name === `${t} lain`),
      true
    );
    const hal = await service.jelajah(saya.auth, { search: t, pageSize: 2, page: 2 });
    assert.equal(hal.items.length, 2);
    assert.equal(hal.total, 4);
    const besar = await service.jelajah(saya.auth, { search: t, pageSize: 5000 });
    assert.equal(besar.pageSize, 50);
  });
});
