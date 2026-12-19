/**
 * PWA Anggota 1.0 (Event): pembatalan, "yang perlu dibawa", penyelenggara + narahubung (hanya waUrl), avatar peserta (maks 3, tanpa
 * data pribadi), status turunan, dan akses ditolak lintas komunitas. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:event-batal (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { EventsService } from './events.service';

let prisma: PrismaService;
let service: EventsService;
const eventIds: string[] = [];
const notified: { userId: string; title: string; body: string }[] = [];

before(async () => {
  prisma = await createTestPrisma();
  const notifier = {
    notify: async (userId: string, _type: string, title: string, body: string) => {
      notified.push({ userId, title, body });
    }
  };
  service = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma), notifier as never);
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

let phoneSeq = 0;
/** Nomor unik per panggilan (kolom phone unik): 0812 + 8 digit. */
const uniquePhone = () => `0812${String(10_000_000 + (Date.now() % 50_000_000) + ++phoneSeq).padStart(8, '0')}`;

async function anggota(komunitasId: string, name: string) {
  const u = await makeUser(prisma);
  await prisma.user.update({ where: { id: u.id }, data: { name, phone: uniquePhone() } });
  const m = await makeMembership(prisma, u.id, komunitasId, 'ANGGOTA');
  return { u, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role: 'ANGGOTA' }]) };
}

async function komunitas(kecamatan = 'Uji') {
  const k = await makeKomunitas(prisma);
  if (kecamatan !== 'Uji') await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan } });
  const a = await anggota(k.id, 'Agus Setiawan');
  const up = await makeUser(prisma);
  const phone = uniquePhone();
  await prisma.user.update({ where: { id: up.id }, data: { name: 'Ratna Kusuma', phone, phonePublic: true } });
  const mp = await makeMembership(prisma, up.id, k.id, 'PENGURUS');
  const pengurus = authUser(up.id, [{ membershipId: mp.id, komunitasId: k.id, role: 'PENGURUS' }]);
  return { k, a, pengurus, pengurusMembershipId: mp.id, phone, waUrl: `https://wa.me/62${phone.slice(1)}` };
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

type Detail = Record<string, any>;

describe('event: yang perlu dibawa, penyelenggara, narahubung, avatar peserta', () => {
  it('bawaan_disimpan_dan_dipecah_per_baris_di_detail_dan_daftar', async () => {
    const s = await komunitas();
    const e = await track(
      service.create(
        dto({ komunitasId: s.k.id, bringItems: 'Sarung tangan\r\n Botol minum \n\nAlas kaki nyaman' }),
        s.pengurus.id,
        s.pengurus
      )
    );
    assert.equal(e.createdById, s.pengurus.id);
    const d = (await service.detail(e.id, s.a.auth)) as Detail;
    assert.deepEqual(d.bringList, ['Sarung tangan', 'Botol minum', 'Alas kaki nyaman']);
    const list = await service.list({ komunitasId: s.k.id, scope: 'KOMUNITAS' }, s.a.auth);
    const item = list.items.find((i) => i.id === e.id)!;
    assert.deepEqual(item.bringList, ['Sarung tangan', 'Botol minum', 'Alas kaki nyaman']);

    await service.update(e.id, { bringItems: 'Topi' }, s.pengurus.id, s.pengurus);
    assert.deepEqual(((await service.detail(e.id, s.a.auth)) as Detail).bringList, ['Topi']);
    await service.update(e.id, { bringItems: null }, s.pengurus.id, s.pengurus);
    assert.deepEqual(((await service.detail(e.id, s.a.auth)) as Detail).bringList, []);
  });

  it('penyelenggara_narahubung_hanya_waUrl_tanpa_nomor_mentah_dan_hormati_phonePublic', async () => {
    const s = await komunitas();
    await prisma.komunitas.update({ where: { id: s.k.id }, data: { contactMembershipId: s.pengurusMembershipId } });
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    const d = (await service.detail(e.id, s.a.auth)) as Detail;
    assert.deepEqual(d.organizer, { role: 'PENGURUS', name: 'Ratna Kusuma' });
    assert.equal(d.contact.name, 'Ratna Kusuma');
    assert.equal(d.contact.waUrl, s.waUrl);
    assert.ok(!('phone' in d.contact));

    // Nomor tidak dipublikasikan: tombol Hubungi tidak punya tautan.
    await prisma.user.update({ where: { id: s.pengurus.id }, data: { phonePublic: false } });
    const d2 = (await service.detail(e.id, s.a.auth)) as Detail;
    assert.equal(d2.contact.waUrl, null);
    assert.ok(!JSON.stringify(d2).includes(s.phone.slice(1)));
  });

  it('event_global_organizer_ADMIN_tanpa_narahubung_dan_event_lama_tanpa_pembuat', async () => {
    const s = await komunitas();
    const admin = await superAdmin();
    const g = await track(service.create(dto(), admin.id, admin));
    const d = (await service.detail(g.id, s.a.auth)) as Detail;
    assert.equal(d.organizer.role, 'ADMIN');
    assert.equal(d.contact, null);

    const lama = await track(
      prisma.event.create({ data: { title: 'Lama', description: 'x', startsAt: new Date(Date.now() + 3_600_000), komunitasId: s.k.id } })
    );
    const dl = (await service.detail(lama.id, s.a.auth)) as Detail;
    assert.deepEqual(dl.organizer, { role: 'PENGURUS', name: null });
    assert.equal(dl.status, 'AKAN_DATANG');
    assert.deepEqual(dl.bringList, []);
  });

  it('avatar_peserta_maks_3_hanya_inisial_dan_nama_depan_urut_daftar', async () => {
    const s = await komunitas();
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    const names = ['Rina Aulia', 'Agus Setiawan', 'budi hartono', 'Dewi Lestari'];
    for (const [i, n] of names.entries()) {
      const p = await anggota(s.k.id, n);
      await prisma.eventParticipant.create({
        data: { eventId: e.id, membershipId: p.m.id, registeredAt: new Date(Date.now() - (names.length - i) * 60_000) }
      });
    }
    const d = (await service.detail(e.id, s.a.auth)) as Detail;
    assert.equal(d.participantCount, 4);
    assert.deepEqual(d.participantPreview, [
      { initial: 'R', firstName: 'Rina' },
      { initial: 'A', firstName: 'Agus' },
      { initial: 'B', firstName: 'budi' }
    ]);
    const json = JSON.stringify(d);
    for (const bocor of ['Aulia', 'Hartono', 'Lestari']) assert.ok(!json.includes(bocor), `bocor: ${bocor}`);
    assert.ok(!('participants' in d));
    const item = (await service.list({ komunitasId: s.k.id, scope: 'KOMUNITAS' }, s.a.auth)).items.find((i) => i.id === e.id)!;
    assert.equal(item.participantPreview.length, 3);
    assert.ok(item.participantPreview.every((p) => Object.keys(p).sort().join() === 'firstName,initial'));
  });
});

describe('event: pembatalan', () => {
  it('pengurus_membatalkan_status_alasan_pendaftar_diberi_tahu_dan_riwayat', async () => {
    const s = await komunitas();
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await service.register(e.id, { membershipId: s.a.m.id }, s.a.auth);
    notified.length = 0;

    const r = await service.cancel(e.id, '  Hujan deras  ', s.pengurus);
    assert.equal(r.status, 'DIBATALKAN');
    assert.equal(r.cancelReason, 'Hujan deras');
    assert.equal(r.notifiedCount, 1);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].userId, s.a.u.id);
    assert.equal(notified[0].title, 'Event dibatalkan');
    assert.ok(notified[0].body.includes('Hujan deras'));

    const d = (await service.detail(e.id, s.a.auth)) as Detail;
    assert.equal(d.status, 'DIBATALKAN');
    assert.equal(d.cancelReason, 'Hujan deras');
    assert.ok(d.cancelledAt);
    assert.equal(d.registrationOpen, false);

    // Tidak muncul di Akan datang, muncul di Riwayat (walau jadwal belum lewat).
    const up = await service.list({ komunitasId: s.k.id, when: 'upcoming' }, s.a.auth);
    assert.ok(!up.items.some((i) => i.id === e.id));
    const past = await service.list({ komunitasId: s.k.id, when: 'past' }, s.a.auth);
    const item = past.items.find((i) => i.id === e.id)!;
    assert.equal(item.status, 'DIBATALKAN');
    assert.equal(item.cancelReason, 'Hujan deras');

    const log = await prisma.auditLog.findFirst({ where: { entityId: e.id, action: 'EVENT_CANCELLED' } });
    assert.equal(log?.komunitasId, s.k.id);
  });

  it('batal_dua_kali_409_daftar_dan_ubah_setelah_batal_ditolak', async () => {
    const s = await komunitas();
    const b = await anggota(s.k.id, 'Siti Rahma');
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await service.cancel(e.id, 'Alasan', s.pengurus);
    await assert.rejects(service.cancel(e.id, 'Lagi', s.pengurus), ConflictException);
    await assert.rejects(service.register(e.id, { membershipId: b.m.id }, b.auth), BadRequestException);
    await assert.rejects(service.update(e.id, { title: 'Ganti' }, s.pengurus.id, s.pengurus), BadRequestException);
    await assert.rejects(service.cancel('tidak-ada', 'x', s.pengurus), NotFoundException);
  });

  it('batal_ditolak_bila_poin_sudah_dibagikan', async () => {
    const s = await komunitas();
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await prisma.event.update({ where: { id: e.id }, data: { pointsAwardedAt: new Date() } });
    await assert.rejects(service.cancel(e.id, 'Terlambat', s.pengurus), BadRequestException);
  });

  it('batal_boleh_saat_berlangsung_ditolak_setelah_selesai', async () => {
    const s = await komunitas();
    const jam = 3_600_000;
    const berlangsung = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await prisma.event.update({
      where: { id: berlangsung.id },
      data: { startsAt: new Date(Date.now() - jam), endsAt: new Date(Date.now() + jam) }
    });
    const r = await service.cancel(berlangsung.id, 'Hujan deras', s.pengurus);
    assert.equal(r.status, 'DIBATALKAN');
    const selesai = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await prisma.event.update({
      where: { id: selesai.id },
      data: { startsAt: new Date(Date.now() - 3 * jam), endsAt: new Date(Date.now() - jam) }
    });
    await assert.rejects(service.cancel(selesai.id, 'Terlambat', s.pengurus), BadRequestException);
  });

  it('hak_batal_anggota_pengurus_lain_adminwilayah_luar_ditolak_admin_berwenang_boleh', async () => {
    const s = await komunitas('Antapani');
    const lain = await komunitas('Coblong');
    const e1 = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    await assert.rejects(service.cancel(e1.id, 'x', s.a.auth), ForbiddenException); // anggota biasa
    await assert.rejects(service.cancel(e1.id, 'x', lain.pengurus), ForbiddenException); // pengurus komunitas lain
    const adminLuar = await adminWilayah('Coblong');
    await assert.rejects(service.cancel(e1.id, 'x', adminLuar), ForbiddenException); // di luar wilayah
    const adminDalam = await adminWilayah('Antapani');
    const r = await service.cancel(e1.id, 'Atas keputusan admin wilayah', adminDalam);
    assert.equal(r.status, 'DIBATALKAN');

    // Event global: hanya Super Admin; Pengurus dan Admin Wilayah ditolak.
    const admin = await superAdmin();
    const g = await track(service.create(dto(), admin.id, admin));
    await assert.rejects(service.cancel(g.id, 'x', s.pengurus), ForbiddenException);
    await assert.rejects(service.cancel(g.id, 'x', adminDalam), ForbiddenException);
    assert.equal((await service.cancel(g.id, 'Dibatalkan pusat', admin)).status, 'DIBATALKAN');
  });

  it('kehadiran_dan_poin_tidak_bisa_diproses_untuk_event_dibatalkan', async () => {
    const s = await komunitas();
    const admin = await superAdmin();
    const e = await track(service.create(dto({ komunitasId: s.k.id }), s.pengurus.id, s.pengurus));
    const part = await service.register(e.id, { membershipId: s.a.m.id }, s.a.auth);
    await service.cancel(e.id, 'Batal', s.pengurus);
    await assert.rejects(service.setParticipantQualification(e.id, part.id, true, s.pengurus), BadRequestException);
    await assert.rejects(service.awardPoints(e.id, admin.id), BadRequestException);
  });
});

describe('event: akses lintas komunitas', () => {
  it('anggota_komunitas_lain_tidak_bisa_melihat_detail_atau_mendaftar_event_komunitas', async () => {
    const a = await komunitas();
    const b = await komunitas();
    const e = await track(service.create(dto({ komunitasId: a.k.id, bringItems: 'Rahasia komunitas A' }), a.pengurus.id, a.pengurus));
    await assert.rejects(service.detail(e.id, b.a.auth), ForbiddenException);
    await assert.rejects(service.register(e.id, { membershipId: b.a.m.id }, b.a.auth), ForbiddenException);
    const list = await service.list({}, b.a.auth);
    assert.ok(!list.items.some((i) => i.id === e.id));
    await assert.rejects(service.list({ komunitasId: a.k.id }, b.a.auth), ForbiddenException);
  });
});
