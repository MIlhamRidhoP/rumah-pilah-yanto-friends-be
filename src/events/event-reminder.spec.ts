/**
 * Pengingat event 24 jam: kirim sekali, tidak kirim ulang, abaikan event dibatalkan / sudah mulai / > 24 jam, abaikan keanggotaan non-ACTIVE.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:event-pengingat (lewat pembungkus uji).
 */
import type { NotificationsService } from '../notifications/notifications.service';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { EventReminderService, formatWaktuWib } from './event-reminder.service';

let prisma: PrismaService;
let service: EventReminderService;
const eventIds: string[] = [];
const sent: { userId: string; type: string; title: string; body: string; meta?: Record<string, unknown> }[] = [];
const HOUR = 3_600_000;

before(async () => {
  prisma = await createTestPrisma();
  const notifier = {
    notify: async (userId: string, type: string, title: string, body: string, meta?: Record<string, unknown>) => {
      sent.push({ userId, type, title, body, meta });
      return {} as never;
    }
  };
  service = new EventReminderService(prisma, notifier as unknown as NotificationsService);
});
after(async () => {
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function setup(opts: { startsInH: number; cancelled?: boolean; location?: string | null }) {
  const k = await makeKomunitas(prisma);
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
  const ev = await prisma.event.create({
    data: {
      title: 'Kerja Bakti Uji',
      description: 'Uji',
      location: opts.location === undefined ? 'Balai RW 05' : opts.location,
      startsAt: new Date(Date.now() + opts.startsInH * HOUR),
      komunitasId: k.id,
      cancelledAt: opts.cancelled ? new Date() : null
    }
  });
  eventIds.push(ev.id);
  const p = await prisma.eventParticipant.create({ data: { eventId: ev.id, membershipId: m.id } });
  return { k, u, m, ev, p };
}
const run = (ev: { id: string }) => service.sendDueReminders(new Date(), [ev.id]);

describe('pengingat event', () => {
  it('kirim sekali lalu tidak kirim ulang', async () => {
    const { u, ev, p } = await setup({ startsInH: 20 });
    sent.length = 0;
    assert.equal(await run(ev), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].userId, u.id);
    assert.equal(sent[0].type, 'EVENT');
    assert.equal(sent[0].title, 'Pengingat event');
    assert.match(sent[0].body, /Kerja Bakti Uji/);
    assert.match(sent[0].body, /WIB/);
    assert.match(sent[0].body, /Balai RW 05/);
    assert.deepEqual(sent[0].meta, { eventId: ev.id });
    assert.ok((await prisma.eventParticipant.findUnique({ where: { id: p.id } }))!.reminderSentAt);
    assert.equal(await run(ev), 0);
    assert.equal(sent.length, 1);
  });

  it('tanpa lokasi: isi tidak memuat lokasi', async () => {
    const { ev } = await setup({ startsInH: 5, location: null });
    sent.length = 0;
    assert.equal(await run(ev), 1);
    assert.doesNotMatch(sent[0].body, /, di /);
  });

  it('klaim atomik: dua proses serentak hanya satu kirim', async () => {
    const { ev } = await setup({ startsInH: 10 });
    sent.length = 0;
    const r = await Promise.all([run(ev), run(ev)]);
    assert.equal(r[0] + r[1], 1);
    assert.equal(sent.length, 1);
  });

  it('abaikan event dibatalkan, sudah mulai, dan lebih dari 24 jam', async () => {
    const a = await setup({ startsInH: 10, cancelled: true });
    const b = await setup({ startsInH: -1 });
    const c = await setup({ startsInH: 30 });
    sent.length = 0;
    for (const x of [a, b, c]) assert.equal(await run(x.ev), 0);
    assert.equal(sent.length, 0);
    for (const x of [a, b, c]) assert.equal((await prisma.eventParticipant.findUnique({ where: { id: x.p.id } }))!.reminderSentAt, null);
  });

  it('tidak kirim ke keanggotaan non-ACTIVE', async () => {
    const { m, ev } = await setup({ startsInH: 10 });
    await prisma.komunitasMembership.update({ where: { id: m.id }, data: { status: 'INACTIVE' } });
    sent.length = 0;
    assert.equal(await run(ev), 0);
    assert.equal(sent.length, 0);
  });

  it('format WIB', () => {
    assert.equal(formatWaktuWib(new Date('2026-12-08T02:00:00Z')), 'Selasa, 8 Desember 2026 pukul 09.00 WIB');
  });
});
