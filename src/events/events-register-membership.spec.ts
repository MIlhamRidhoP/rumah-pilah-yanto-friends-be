/**
 * PERBAIKAN-6 (UK11): pendaftaran event memakai keanggotaan ANGGOTA pengguna di komunitas itu, bukan keanggotaan peran
 * aktif (PENGURUS/PETUGAS). Poin event dari `awardPoints` masuk ke peserta, jadi peserta harus keanggotaan yang punya dompet
 * poin yang terlihat. Tanpa keanggotaan ANGGOTA: 400 berbahasa Indonesia, tidak ada baris peserta. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/events/events-register-membership.spec.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PrismaService } from '../prisma/prisma.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { EventsService } from './events.service';

let prisma: PrismaService;
let service: EventsService;
const emitted: { membershipId: string; points: number }[] = [];
const events: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  const emitter = new EventEmitter2();
  emitter.on('points.earn', (p: { membershipId: string; points: number }) => emitted.push(p));
  service = new EventsService(prisma, emitter, new PointRulesService(prisma));
});
after(async () => {
  await prisma.event.deleteMany({ where: { id: { in: events } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function makeEvent() {
  const e = await prisma.event.create({
    data: { title: 'Event uji', description: 'Uji', startsAt: new Date(Date.now() + 86_400_000), pointsReward: 10 }
  });
  events.push(e.id);
  return e;
}

async function scenario(withAnggota: boolean) {
  const komunitas = await makeKomunitas(prisma);
  const user = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, user.id, komunitas.id, 'PENGURUS');
  const anggota = withAnggota ? await makeMembership(prisma, user.id, komunitas.id, 'ANGGOTA') : null;
  const auth = authUser(user.id, [
    { membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' },
    ...(anggota ? [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' as const }] : [])
  ]);
  return { komunitas, user, pengurus, anggota, auth };
}

const participantsOf = (eventId: string) => prisma.eventParticipant.findMany({ where: { eventId } });

describe('UK11 pendaftaran event memakai keanggotaan Anggota', () => {
  it('pengurus_yang_juga_anggota_terdaftar_dengan_keanggotaan_anggota', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    await service.register(e.id, { membershipId: s.pengurus.id }, s.auth);
    const rows = await participantsOf(e.id);
    assert.deepEqual(
      rows.map((r) => r.membershipId),
      [s.anggota!.id]
    );
  });

  it('poin_event_masuk_ke_keanggotaan_anggota', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    const p = await service.register(e.id, { membershipId: s.pengurus.id }, s.auth);
    // L7 (audit 17 Des): kehadiran baru bisa dicentang setelah event mulai.
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
    await service.setParticipantQualification(e.id, p.id, true, s.auth);
    emitted.length = 0;
    await service.awardPoints(e.id);
    assert.deepEqual(
      emitted.map((p) => p.membershipId),
      [s.anggota!.id]
    );
  });

  it('pengurus_tanpa_keanggotaan_anggota_ditolak_400_tanpa_peserta', async () => {
    const s = await scenario(false);
    const e = await makeEvent();
    await assert.rejects(
      service.register(e.id, { membershipId: s.pengurus.id }, s.auth),
      (err: { status?: number; message?: string }) => err.status === 400 && /Anggota/.test(err.message ?? '')
    );
    assert.equal((await participantsOf(e.id)).length, 0);
  });

  it('anggota_biasa_tetap_terdaftar_dengan_keanggotaannya_sendiri', async () => {
    const komunitas = await makeKomunitas(prisma);
    const user = await makeUser(prisma);
    const anggota = await makeMembership(prisma, user.id, komunitas.id, 'ANGGOTA');
    const auth = authUser(user.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
    const e = await makeEvent();
    await service.register(e.id, { membershipId: anggota.id }, auth);
    assert.deepEqual(
      (await participantsOf(e.id)).map((r) => r.membershipId),
      [anggota.id]
    );
  });

  it('daftar_dua_kali_lewat_peran_berbeda_ditolak_409', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    await service.register(e.id, { membershipId: s.anggota!.id }, s.auth);
    await assert.rejects(service.register(e.id, { membershipId: s.pengurus.id }, s.auth), (err: { status?: number }) => err.status === 409);
    assert.equal((await participantsOf(e.id)).length, 1);
  });

  it('batal_dengan_keanggotaan_pengurus_membatalkan_pendaftaran_anggota', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    await service.register(e.id, { membershipId: s.pengurus.id }, s.auth);
    await service.unregister(e.id, { membershipId: s.pengurus.id }, s.auth);
    assert.equal((await participantsOf(e.id)).length, 0);
  });

  it('pendaftaran_lama_atas_keanggotaan_pengurus_tetap_bisa_dibatalkan', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: s.pengurus.id } });
    await service.unregister(e.id, { membershipId: s.pengurus.id }, s.auth);
    assert.equal((await participantsOf(e.id)).length, 0);
  });

  it('keanggotaan_orang_lain_tetap_ditolak_403', async () => {
    const s = await scenario(true);
    const other = await scenario(true);
    const e = await makeEvent();
    await assert.rejects(
      service.register(e.id, { membershipId: other.anggota!.id }, s.auth),
      (err: { status?: number }) => err.status === 403
    );
  });

  it('no13_daftar_setelah_event_dimulai_ditolak_400', async () => {
    const s = await scenario(true);
    const past = await prisma.event.create({
      data: { title: 'Event sudah mulai', description: 'Uji', startsAt: new Date(Date.now() - 60_000), pointsReward: 10 }
    });
    events.push(past.id);
    await assert.rejects(
      service.register(past.id, { membershipId: s.anggota!.id }, s.auth),
      (err: { status?: number; message?: string }) => err.status === 400 && /dimulai/i.test(err.message ?? '')
    );
    assert.equal((await participantsOf(past.id)).length, 0);
  });

  it('no13_bagikan_poin_dua_kali_atau_bersamaan_hanya_sekali_dan_kedua_ditolak_409', async () => {
    const s = await scenario(true);
    const e = await makeEvent();
    const p = await service.register(e.id, { membershipId: s.anggota!.id }, s.auth);
    // L7 (audit 17 Des): kehadiran baru bisa dicentang setelah event mulai.
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
    await service.setParticipantQualification(e.id, p.id, true, s.auth);
    emitted.length = 0;

    const results = await Promise.allSettled([service.awardPoints(e.id), service.awardPoints(e.id)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1, 'hanya satu panggilan awardPoints yang boleh berhasil');
    assert.equal(rejected.length, 1, 'panggilan kedua harus ditolak');
    assert.equal((rejected[0].reason as { status?: number }).status, 409);
    assert.equal(emitted.length, 1, 'poin event hanya boleh dibagikan sekali');

    // Batal pendaftaran setelah poin dibagikan juga ditolak 400.
    await assert.rejects(
      service.unregister(e.id, { membershipId: s.anggota!.id }, s.auth),
      (err: { status?: number }) => err.status === 400
    );
  });
});
