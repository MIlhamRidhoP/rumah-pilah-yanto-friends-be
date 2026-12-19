/**
 * PWA Anggota 1.0: lingkup event (global = Admin, per komunitas = Pengurus), detail anggota, dan penanda "Hadir" (dicatat staf).
 * Anggota hanya melihat/mendaftar event global + komunitasnya. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:event-lingkup (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { EventsService } from './events.service';

let prisma: PrismaService;
let service: EventsService;
const eventIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  service = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { entityId: { in: eventIds } } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

const besok = () => new Date(Date.now() + 86_400_000).toISOString();
const dto = (extra: Record<string, unknown> = {}) => ({ title: 'Event uji', description: 'Uji', startsAt: besok(), ...extra }) as never;

async function track<T extends { id: string }>(p: Promise<T>): Promise<T> {
  const r = await p;
  eventIds.push(r.id);
  return r;
}

async function komunitas() {
  const k = await makeKomunitas(prisma);
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
  const auth = authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
  const up = await makeUser(prisma);
  const mp = await makeMembership(prisma, up.id, k.id, 'PENGURUS');
  const pengurus = authUser(up.id, [{ membershipId: mp.id, komunitasId: k.id, role: 'PENGURUS' }]);
  return { k, m, auth, pengurus };
}

async function superAdmin() {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'SUPER_ADMIN' } });
  return authUser(u.id, [], 'SUPER_ADMIN');
}

async function adminWilayah(scope: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope: scope } });
  return authUser(u.id, [], 'REGIONAL_ADMIN');
}

const rejects403 = (p: Promise<unknown>) => assert.rejects(p, ForbiddenException);

describe('lingkup event: siapa boleh membuat', () => {
  it('admin_membuat_global_pengurus_membuat_komunitasnya_poin_pengurus_nol_dan_penolakan_lain', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const admin = await superAdmin();

    const global = await track(service.create(dto({ pointsReward: 40 }), admin.id, admin));
    assert.equal(global.komunitasId, null);
    assert.equal(global.pointsReward, 40);

    const lokal = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    assert.equal(lokal.komunitasId, a.k.id);
    assert.equal(lokal.pointsReward, 0, 'tanpa isian poin, Pengurus mendapat 0');
    const adminLokal = await track(service.create(dto({ komunitasId: b.k.id, pointsReward: 15 }), admin.id, admin));
    assert.equal(adminLokal.pointsReward, 15);

    await rejects403(service.create(dto(), a.pengurus.id, a.pengurus)); // Pengurus tidak membuat global
    await rejects403(service.create(dto({ komunitasId: b.k.id }), a.pengurus.id, a.pengurus)); // komunitas lain
    await rejects403(service.create(dto({ komunitasId: a.k.id }), a.auth.id, a.auth)); // anggota biasa
    await assert.rejects(service.create(dto({ komunitasId: a.k.id, pointsReward: 150 }), a.pengurus.id, a.pengurus), BadRequestException); // di atas batas bawaan 100;
    await assert.rejects(service.create(dto({ komunitasId: 'tidak-ada' }), admin.id, admin), NotFoundException);
  });

  it('ubah_dan_hapus_mengikuti_lingkup', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const admin = await superAdmin();
    const global = await track(service.create(dto(), admin.id, admin));
    const lokal = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));

    assert.equal((await service.update(lokal.id, { title: 'Judul baru' }, a.pengurus.id, a.pengurus)).title, 'Judul baru');
    await assert.rejects(service.update(lokal.id, { pointsReward: 101 }, a.pengurus.id, a.pengurus), BadRequestException);
    await rejects403(service.update(lokal.id, { title: 'x' }, b.pengurus.id, b.pengurus));
    await rejects403(service.update(global.id, { title: 'x' }, a.pengurus.id, a.pengurus));
    await rejects403(service.remove(global.id, a.pengurus.id, a.pengurus));
    await rejects403(service.remove(lokal.id, b.pengurus.id, b.pengurus));
    assert.deepEqual(await service.remove(lokal.id, a.pengurus.id, a.pengurus), { removed: true });
  });

  it('admin_wilayah_hanya_event_komunitas_sewilayah_dan_tidak_global', async () => {
    const a = await komunitas(); // kecamatan fixture 'Uji'
    const sewilayah = await adminWilayah('Uji');
    const luar = await adminWilayah('Wilayah Lain');
    await track(service.create(dto({ komunitasId: a.k.id }), sewilayah.id, sewilayah));
    await rejects403(service.create(dto({ komunitasId: a.k.id }), luar.id, luar));
    await rejects403(service.create(dto(), sewilayah.id, sewilayah));
  });
});

describe('lingkup event: siapa melihat dan mendaftar', () => {
  it('daftar_hanya_global_dan_komunitas_sendiri_dengan_lencana_filter_lingkup_dan_kursi', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const admin = await superAdmin();
    const global = await track(service.create(dto({ capacity: 3 }), admin.id, admin));
    const lokalA = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    const lokalB = await track(service.create(dto({ komunitasId: b.k.id }), b.pengurus.id, b.pengurus));

    const lihat = async (u: typeof a.auth, q: Record<string, unknown> = {}) =>
      (await service.list({ pageSize: 100, ...q } as never, u)).items;
    const idsA = (await lihat(a.auth)).map((e) => e.id);
    assert.ok(idsA.includes(global.id) && idsA.includes(lokalA.id) && !idsA.includes(lokalB.id));
    const idsB = (await lihat(b.auth)).map((e) => e.id);
    assert.ok(idsB.includes(lokalB.id) && !idsB.includes(lokalA.id));

    const itemA = (await lihat(a.auth)).find((e) => e.id === lokalA.id);
    assert.equal(itemA?.scope, 'KOMUNITAS');
    assert.equal(itemA?.komunitasName, a.k.name);
    const itemG = (await lihat(a.auth)).find((e) => e.id === global.id);
    assert.equal(itemG?.scope, 'GLOBAL');
    assert.equal(itemG?.seatsLeft, 3);

    const hanyaGlobal = (await lihat(a.auth, { scope: 'GLOBAL' })).map((e) => e.id);
    assert.ok(hanyaGlobal.includes(global.id) && !hanyaGlobal.includes(lokalA.id));
    const hanyaKomunitas = (await lihat(a.auth, { scope: 'KOMUNITAS' })).map((e) => e.id);
    assert.ok(hanyaKomunitas.includes(lokalA.id) && !hanyaKomunitas.includes(global.id));

    await rejects403(service.list({ komunitasId: b.k.id } as never, a.auth));

    // Admin global melihat semua; Admin Wilayah luar wilayah tidak melihat event komunitas itu.
    const semua = (await lihat(admin)).map((e) => e.id);
    assert.ok(semua.includes(lokalA.id) && semua.includes(lokalB.id));
    const luar = await adminWilayah('Wilayah Lain');
    const idsLuar = (await lihat(luar)).map((e) => e.id);
    assert.ok(idsLuar.includes(global.id) && !idsLuar.includes(lokalA.id));
  });

  it('mendaftar_event_komunitas_lain_ditolak_403_tanpa_baris_peserta_dan_milik_sendiri_serta_global_boleh', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const admin = await superAdmin();
    const global = await track(service.create(dto(), admin.id, admin));
    const lokalA = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    const lokalB = await track(service.create(dto({ komunitasId: b.k.id }), b.pengurus.id, b.pengurus));

    await rejects403(service.register(lokalB.id, { membershipId: a.m.id }, a.auth));
    assert.equal(await prisma.eventParticipant.count({ where: { eventId: lokalB.id } }), 0);
    await service.register(lokalA.id, { membershipId: a.m.id }, a.auth);
    await service.register(global.id, { membershipId: a.m.id }, a.auth);
    assert.equal(await prisma.eventParticipant.count({ where: { membershipId: a.m.id } }), 2);
  });

  it('detail_anggota_event_komunitas_lain_403_dan_status_daftar_kursi_milik_sendiri', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const e = await track(service.create(dto({ komunitasId: a.k.id, capacity: 2 }), a.pengurus.id, a.pengurus));

    const sebelum = await service.detail(e.id, a.auth);
    assert.equal(sebelum.isRegistered, false);
    assert.equal(sebelum.seatsLeft, 2);
    assert.equal(sebelum.registrationOpen, true);
    assert.equal(sebelum.hasStarted, false);
    assert.equal(sebelum.scope, 'KOMUNITAS');
    assert.equal('participants' in sebelum, false, 'detail anggota tidak membawa daftar peserta');

    await rejects403(service.detail(e.id, b.auth));
    await assert.rejects(service.detail('tidak-ada', a.auth), NotFoundException);

    await service.register(e.id, { membershipId: a.m.id }, a.auth);
    const sesudah = await service.detail(e.id, a.auth);
    assert.equal(sesudah.isRegistered, true);
    assert.equal(sesudah.seatsLeft, 1);
    assert.equal(sesudah.attended, false);
    assert.ok(sesudah.registeredAt);
  });

  it('kuota_penuh_menutup_pendaftaran_di_detail', async () => {
    const a = await komunitas();
    const e = await track(service.create(dto({ komunitasId: a.k.id, capacity: 1 }), a.pengurus.id, a.pengurus));
    await service.register(e.id, { membershipId: a.m.id }, a.auth);
    const lain = await makeUser(prisma);
    const lm = await makeMembership(prisma, lain.id, a.k.id, 'ANGGOTA');
    const lainAuth = authUser(lain.id, [{ membershipId: lm.id, komunitasId: a.k.id, role: 'ANGGOTA' }]);
    const d = await service.detail(e.id, lainAuth);
    assert.equal(d.isFull, true);
    assert.equal(d.registrationOpen, false);
    assert.equal(d.seatsLeft, 0);
  });

  it('peserta_event_komunitas_hanya_terlihat_pengurus_komunitas_itu', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const e = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    assert.equal((await service.findOne(e.id, a.pengurus)).id, e.id);
    await rejects403(service.findOne(e.id, b.pengurus));
  });
});

describe('penanda Hadir (dicatat staf)', () => {
  it('pengurus_menandai_hadir_terlihat_di_detail_dan_daftar_anggota_serta_hitungan_hadir', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const e = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    await service.register(e.id, { membershipId: a.m.id }, a.auth);
    const peserta = await prisma.eventParticipant.findFirstOrThrow({ where: { eventId: e.id, membershipId: a.m.id } });

    // Anggota tidak bisa menandai dirinya hadir; Pengurus komunitas lain juga tidak.
    await rejects403(service.setParticipantQualification(e.id, peserta.id, true, a.auth));
    await rejects403(service.setParticipantQualification(e.id, peserta.id, true, b.pengurus));
    assert.equal((await service.detail(e.id, a.auth)).attended, false);

    // L7: sebelum event mulai, centang hadir ditolak.
    await assert.rejects(service.setParticipantQualification(e.id, peserta.id, true, a.pengurus), /belum dimulai/);
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
    await service.setParticipantQualification(e.id, peserta.id, true, a.pengurus);
    const d = await service.detail(e.id, a.auth);
    assert.equal(d.attended, true);
    assert.ok(d.attendedAt);
    assert.equal(d.attendedCount, 1);
    const item = (await service.list({ pageSize: 100 } as never, a.auth)).items.find((x) => x.id === e.id);
    assert.equal(item?.attended, true);
    assert.equal(item?.attendedCount, 1);

    // Dicabut kembali oleh staf.
    await service.setParticipantQualification(e.id, peserta.id, false, a.pengurus);
    assert.equal((await service.detail(e.id, a.auth)).attended, false);
  });
});
