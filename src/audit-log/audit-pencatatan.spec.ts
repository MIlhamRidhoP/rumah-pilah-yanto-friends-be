/**
 * O9: pencatatan jejak audit untuk aksi yang sebelumnya belum tercatat (katalog sampah, anggota/undangan/permintaan bergabung,
 * pengaturan komunitas dan tautan, event, pengguna oleh admin). Tiap kelompok: entri tertulis dengan action, komunitasId, dan diff
 * yang benar; tidak ada sandi di diff. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:audit-pencatatan (lewat pembungkus jalan.sh)
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { EventsService } from '../events/events.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { UsersService } from '../users/users.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';

let prisma: PrismaService;
let catalog: WasteCatalogService;
let komunitasSvc: KomunitasService;
let events: EventsService;
let users: UsersService;
const eventIds: string[] = [];
const catalogIds: string[] = [];
const extraEmails: string[] = [];

type Diff = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function logs(entityType: string, entityId: string, action?: string) {
  return prisma.auditLog.findMany({ where: { entityType, entityId, ...(action ? { action } : {}) }, orderBy: { createdAt: 'asc' } });
}
async function one(entityType: string, entityId: string, action: string) {
  const rows = await logs(entityType, entityId, action);
  assert.equal(rows.length, 1, `harus satu entri ${action}, ada ${rows.length}`);
  return { ...rows[0], d: rows[0].diff as Diff };
}
const sandiTidakAda = (d: unknown) => assert.ok(!/pass|sandi|token|hash/i.test(JSON.stringify(d)), 'diff memuat kata sandi/token');

async function superAdmin() {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'SUPER_ADMIN' } });
  return u;
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  catalog = new WasteCatalogService(prisma);
  komunitasSvc = new KomunitasService(
    prisma,
    auth,
    { notify: async () => undefined } as never,
    { syncCatalogWithFacilities: async () => undefined } as never
  );
  events = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
  users = new UsersService(prisma, auth);
});

after(async () => {
  await prisma.eventParticipant.deleteMany({ where: { eventId: { in: eventIds } } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: catalogIds } } });
  if (extraEmails.length) {
    const extra = await prisma.user.findMany({ where: { email: { in: extraEmails } }, select: { id: true } });
    const ids = extra.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] } });
    await prisma.komunitasMembership.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.globalRoleAssignment.deleteMany({ where: { user: { email: { startsWith: 'uji-' } } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('O9: katalog sampah', () => {
  it('buat_ubah_harga_arsip_hapus_item_komunitas_tercatat', async () => {
    const k = await makeKomunitas(prisma);
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, 'PENGURUS');
    const actor = authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'PENGURUS' }]);

    const sku = `UJI-${randomUUID().slice(0, 8)}`;
    const item = await catalog.create(
      { komunitasId: k.id, sku, name: 'Botol uji', category: 'PLASTIK', uom: 'KG', currentPrice: 1000 } as never,
      actor
    );
    catalogIds.push(item.id);
    const c = await one('WasteCatalogItem', item.id, 'CATALOG_ITEM_CREATED');
    assert.equal(c.komunitasId, k.id);
    assert.equal(c.actorId, u.id);
    assert.equal(c.d.sku, sku);
    assert.equal(c.d.price, 1000);

    await catalog.update(item.id, { name: 'Botol uji baru' } as never, actor);
    const up = await one('WasteCatalogItem', item.id, 'CATALOG_ITEM_UPDATED');
    assert.equal(up.komunitasId, k.id);
    assert.deepEqual(up.d.name, { from: 'Botol uji', to: 'Botol uji baru' });

    await catalog.updatePrice(item.id, { price: 1500 } as never, actor);
    const pr = await one('WasteCatalogItem', item.id, 'CATALOG_PRICE_CHANGED');
    assert.equal(pr.komunitasId, k.id);
    assert.deepEqual(pr.d.price, { from: 1000, to: 1500 });
    assert.ok(typeof pr.d.effectiveDate === 'string');

    await catalog.update(item.id, { status: 'ARCHIVED' } as never, actor);
    const ar = await one('WasteCatalogItem', item.id, 'CATALOG_ITEM_ARCHIVED');
    assert.deepEqual(ar.d.status, { from: 'ACTIVE', to: 'ARCHIVED' });

    await catalog.remove(item.id, actor);
    const del = await one('WasteCatalogItem', item.id, 'CATALOG_ITEM_DELETED');
    assert.equal(del.komunitasId, k.id);
    assert.equal(del.d.name, 'Botol uji baru');
  });

  it('item_global_komunitasId_null_dan_tanpa_perubahan_tidak_menulis', async () => {
    const admin = await superAdmin();
    const actor = authUser(admin.id, [], 'SUPER_ADMIN');
    const sku = `UJIG-${randomUUID().slice(0, 8)}`;
    const item = await catalog.create({ sku, name: 'Global uji', category: 'KERTAS', uom: 'KG' } as never, actor);
    catalogIds.push(item.id);
    const c = await one('WasteCatalogItem', item.id, 'CATALOG_ITEM_CREATED');
    assert.equal(c.komunitasId, null);
    await catalog.update(item.id, { name: 'Global uji' } as never, actor);
    assert.equal((await logs('WasteCatalogItem', item.id, 'CATALOG_ITEM_UPDATED')).length, 0);
  });
});

describe('O9: anggota, undangan, permintaan bergabung', () => {
  it('tambah_anggota_baru_tanpa_sandi_di_diff', async () => {
    const k = await makeKomunitas(prisma);
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'PENGURUS');
    const email = `uji-baru-${randomUUID().slice(0, 8)}@example.test`;
    extraEmails.push(email);
    const res = await komunitasSvc.addMember(
      k.id,
      { email, name: 'Warga Baru', role: 'ANGGOTA', password: 'RahasiaBanget123' } as never,
      u.id
    );
    assert.equal(res.invited, false);
    const membershipId = (res as { membership: { id: string } }).membership.id;
    const e = await one('KomunitasMembership', membershipId, 'KOMUNITAS_MEMBER_ADDED');
    assert.equal(e.komunitasId, k.id);
    assert.equal(e.actorId, u.id);
    assert.equal(e.d.role, 'ANGGOTA');
    assert.equal(e.d.accountCreated, true);
    sandiTidakAda(e.diff);
    assert.ok(!JSON.stringify(e.diff).includes('RahasiaBanget123'));
  });

  it('status_hapus_anggota_dan_undangan_kirim_batal', async () => {
    const k = await makeKomunitas(prisma);
    const p = await makeUser(prisma);
    const pm = await makeMembership(prisma, p.id, k.id, 'PENGURUS');
    await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'PENGURUS'); // pengurus lain agar aturan "terakhir" lolos
    const w = await makeUser(prisma);
    const wm = await makeMembership(prisma, w.id, k.id, 'ANGGOTA');
    const actor = authUser(p.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);

    await komunitasSvc.updateMemberStatus(k.id, wm.id, { status: 'INACTIVE', reason: 'Uji' } as never, actor);
    const st = await one('KomunitasMembership', wm.id, 'KOMUNITAS_MEMBER_STATUS_CHANGED');
    assert.equal(st.komunitasId, k.id);
    assert.deepEqual(st.d.status, { from: 'ACTIVE', to: 'INACTIVE' });

    await komunitasSvc.removeMember(k.id, wm.id, actor);
    const rm = await one('KomunitasMembership', wm.id, 'KOMUNITAS_MEMBER_REMOVED');
    assert.equal(rm.komunitasId, k.id);
    assert.equal(rm.d.role, 'ANGGOTA');

    // undangan: akun sudah ada dan bukan anggota komunitas ini
    const target = await makeUser(prisma);
    const inv = (await komunitasSvc.addMember(k.id, { email: target.email, name: 'x', role: 'ANGGOTA' } as never, p.id)) as {
      invited: true;
      invitation: { id: string };
    };
    const sent = await one('KomunitasInvitation', inv.invitation.id, 'KOMUNITAS_INVITATION_SENT');
    assert.equal(sent.komunitasId, k.id);
    assert.equal(sent.d.role, 'ANGGOTA');
    assert.ok(!JSON.stringify(sent.diff).includes(target.email));

    await komunitasSvc.cancelInvitation(k.id, inv.invitation.id, p.id);
    const canc = await one('KomunitasInvitation', inv.invitation.id, 'KOMUNITAS_INVITATION_CANCELLED');
    assert.equal(canc.komunitasId, k.id);
    assert.equal(canc.actorId, p.id);
    assert.deepEqual(canc.d.status, { from: 'PENDING', to: 'CANCELLED' });
  });

  it('setujui_dan_tolak_permintaan_bergabung', async () => {
    const k = await makeKomunitas(prisma);
    const p = await makeUser(prisma);
    await makeMembership(prisma, p.id, k.id, 'PENGURUS');
    const a = await makeUser(prisma);
    const b = await makeUser(prisma);
    const ra = await prisma.komunitasJoinRequest.create({ data: { komunitasId: k.id, userId: a.id } });
    const rb = await prisma.komunitasJoinRequest.create({ data: { komunitasId: k.id, userId: b.id } });

    await komunitasSvc.resolveJoinRequest(k.id, ra.id, { status: 'APPROVED' } as never, p.id);
    const ok = await one('KomunitasJoinRequest', ra.id, 'KOMUNITAS_JOIN_REQUEST_APPROVED');
    assert.equal(ok.komunitasId, k.id);
    assert.equal(ok.d.userId, a.id);

    await komunitasSvc.resolveJoinRequest(k.id, rb.id, { status: 'REJECTED', reason: 'Di luar wilayah' } as never, p.id);
    const no = await one('KomunitasJoinRequest', rb.id, 'KOMUNITAS_JOIN_REQUEST_REJECTED');
    assert.equal(no.komunitasId, k.id);
    assert.equal(no.d.reason, 'Di luar wilayah');
    await prisma.komunitasMembership.deleteMany({ where: { userId: { in: [a.id, b.id] } } });
    await prisma.komunitasJoinRequest.deleteMany({ where: { komunitasId: k.id } });
  });
});

describe('O9: pengaturan komunitas dan tautan', () => {
  it('profil_fasilitas_mode_imbalan_dan_tautan', async () => {
    const k = await makeKomunitas(prisma);
    const k2 = await makeKomunitas(prisma);
    const p = await makeUser(prisma);
    await makeMembership(prisma, p.id, k.id, 'PENGURUS');
    await makeMembership(prisma, p.id, k2.id, 'PENGURUS');

    await komunitasSvc.update(k.id, { description: 'Deskripsi baru', address: 'Jl. Baru 1', contactPhone: '081200000000' } as never, p.id);
    const pr = await one('Komunitas', k.id, 'KOMUNITAS_PROFILE_UPDATED');
    assert.equal(pr.komunitasId, k.id);
    assert.deepEqual(pr.d.address, { from: 'Alamat uji', to: 'Jl. Baru 1' });
    assert.deepEqual(pr.d.contactPhone, { changed: true });
    assert.ok(!JSON.stringify(pr.diff).includes('081200000000'));

    await komunitasSvc.update(k.id, { facilities: ['PLASTIK'] } as never, p.id);
    const fa = await one('Komunitas', k.id, 'KOMUNITAS_FACILITIES_CHANGED');
    assert.equal(fa.komunitasId, k.id);
    assert.deepEqual(fa.d.activated, ['PLASTIK']);

    await komunitasSvc.update(k.id, { rewardDisplay: 'RUPIAH' } as never, p.id);
    const rw = await one('Komunitas', k.id, 'KOMUNITAS_REWARD_MODE_CHANGED');
    assert.deepEqual(rw.d.rewardDisplay, { from: 'BOTH', to: 'RUPIAH' });

    const link = await komunitasSvc.createLink(k.id, { linkedKomunitasId: k2.id, specialization: 'Plastik' } as never, p.id);
    const lc = await one('CommunityLink', link.id, 'KOMUNITAS_LINK_CREATED');
    assert.equal(lc.komunitasId, k.id);
    assert.equal(lc.d.linkedKomunitasId, k2.id);
    assert.equal(lc.d.status, 'PENDING');

    await komunitasSvc.updateLink(k2.id, link.id, { status: 'CONNECTED' } as never, p.id);
    const lu = await one('CommunityLink', link.id, 'KOMUNITAS_LINK_UPDATED');
    assert.equal(lu.komunitasId, k2.id);
    assert.deepEqual(lu.d.status, { from: 'PENDING', to: 'CONNECTED' });
  });
});

describe('O9: event (admin)', () => {
  it('buat_ubah_kualifikasi_bagikan_poin_hapus', async () => {
    const admin = await superAdmin();
    const actor = authUser(admin.id, [], 'SUPER_ADMIN');
    const k = await makeKomunitas(prisma);
    const w = await makeUser(prisma);
    const wm = await makeMembership(prisma, w.id, k.id, 'ANGGOTA');

    const startsAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const ev = await events.create({ title: 'Event uji', description: 'Deskripsi', startsAt, pointsReward: 20 } as never, admin.id);
    eventIds.push(ev.id);
    const c = await one('Event', ev.id, 'EVENT_CREATED');
    assert.equal(c.komunitasId, null);
    assert.equal(c.d.pointsReward, 20);

    await events.update(ev.id, { title: 'Event uji 2', pointsReward: 30 } as never, admin.id);
    const up = await one('Event', ev.id, 'EVENT_UPDATED');
    assert.deepEqual(up.d.title, { from: 'Event uji', to: 'Event uji 2' });
    assert.deepEqual(up.d.pointsReward, { from: 20, to: 30 });

    const part = await prisma.eventParticipant.create({ data: { eventId: ev.id, membershipId: wm.id } });
    await prisma.event.update({ where: { id: ev.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: setelah event mulai
    await events.setParticipantQualification(ev.id, part.id, true, actor);
    const q = await one('EventParticipant', part.id, 'EVENT_PARTICIPANT_QUALIFICATION_SET');
    assert.equal(q.komunitasId, k.id);
    assert.deepEqual(q.d.qualified, { from: false, to: true });

    const res = await events.awardPoints(ev.id, admin.id);
    assert.equal(res.awardedCount, 1);
    const aw = await one('Event', ev.id, 'EVENT_POINTS_AWARDED');
    assert.equal(aw.d.participantCount, 1);
    assert.equal(aw.d.pointsPerParticipant, 30);
    assert.equal(aw.d.totalPoints, 30);

    await events.remove(ev.id, admin.id);
    const del = await one('Event', ev.id, 'EVENT_DELETED');
    assert.equal(del.d.title, 'Event uji 2');
    assert.equal(del.d.participantCount, 1);
  });
});

describe('O9: pengguna oleh admin', () => {
  it('hapus_pengguna_aktif_di_satu_komunitas_memuat_komunitasId', async () => {
    const admin = await superAdmin();
    const k = await makeKomunitas(prisma);
    const target = await makeUser(prisma);
    await makeMembership(prisma, target.id, k.id, 'ANGGOTA');
    await users.deleteUser(target.id, admin.id, 'duplikat');
    const e = await one('User', target.id, 'ADMIN_USER_DELETE');
    assert.equal(e.komunitasId, k.id);
    sandiTidakAda(e.diff);
  });

  it('hapus_pengguna_tanpa_komunitas_komunitasId_null', async () => {
    const admin = await superAdmin();
    const target = await makeUser(prisma);
    await users.deleteUser(target.id, admin.id);
    const e = await one('User', target.id, 'ADMIN_USER_DELETE');
    assert.equal(e.komunitasId, null);
  });
});
