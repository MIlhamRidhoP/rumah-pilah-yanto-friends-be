/**
 * Perbaikan temuan audit keamanan (butir 4-6): kapasitas event di dalam transaksi, throttle register komunitas,
 * 404 eksplisit assertOwnership admin, kunci enkripsi MFA wajib di production. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:audit-keamanan
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_THROTTLE } from '../auth/auth-throttle';
import { MfaService } from '../auth/mfa.service';
import { KomunitasController } from '../komunitas/komunitas.controller';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { EventsService } from '../events/events.service';
import { RewardsService } from '../rewards/rewards.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';

let prisma: PrismaService;
const eventIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
});
after(async () => {
  await prisma.eventParticipant.deleteMany({ where: { eventId: { in: eventIds } } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('events.register: kapasitas dihitung ulang di transaksi', () => {
  it('pendaftaran_serentak_tidak_melebihi_kapasitas', async () => {
    const service = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
    const e = await prisma.event.create({
      data: { title: 'Kapasitas uji', description: 'Uji', startsAt: new Date(Date.now() + 86_400_000), pointsReward: 1, capacity: 2 }
    });
    eventIds.push(e.id);
    const k = await makeKomunitas(prisma);
    const peserta = [];
    for (let i = 0; i < 6; i += 1) {
      const u = await makeUser(prisma);
      const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
      peserta.push({ m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]) });
    }
    const hasil = await Promise.allSettled(peserta.map((p) => service.register(e.id, { membershipId: p.m.id }, p.auth)));
    assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 2, 'tepat sebanyak kapasitas');
    for (const h of hasil.filter((x) => x.status === 'rejected') as PromiseRejectedResult[]) {
      assert.match((h.reason as Error).message, /Kapasitas event sudah penuh/);
    }
    assert.equal(await prisma.eventParticipant.count({ where: { eventId: e.id } }), 2);
  });
});

describe('komunitas register dibatasi laju', () => {
  it('register_memakai_ThrottlerGuard_dan_batas_login', () => {
    const h = KomunitasController.prototype.register as unknown as object;
    const guards = (Reflect.getMetadata('__guards__', h) ?? []) as unknown[];
    assert.ok(guards.includes(ThrottlerGuard));
    assert.equal(Reflect.getMetadata('THROTTLER:LIMITdefault', h), AUTH_THROTTLE.login.limit);
    assert.equal(Reflect.getMetadata('THROTTLER:TTLdefault', h), AUTH_THROTTLE.login.ttl);
  });
});

describe('rewards.assertOwnership: admin dengan membership tidak ada', () => {
  it('404_bukan_lolos_diam_diam', async () => {
    const service = new RewardsService(prisma, new PointsWalletService(prisma), { notify: async () => undefined } as never);
    const admin = authUser(randomUUID(), [], 'SUPER_ADMIN');
    await assert.rejects(service.redeem(randomUUID(), randomUUID(), admin), NotFoundException);
  });
});

describe('MFA_SECRET_ENCRYPTION_KEY di production', () => {
  const base = { JWT_ACCESS_SECRET: 'rahasia-uji-akses' };
  it('production_tanpa_kunci_melempar_galat', () => {
    assert.throws(
      () => new MfaService(prisma, new JwtService({}), fakeConfig({ ...base, NODE_ENV: 'production' }) as never),
      /MFA_SECRET_ENCRYPTION_KEY wajib/
    );
  });
  it('production_dengan_kunci_berfungsi', () => {
    const key = 'a'.repeat(64);
    assert.doesNotThrow(
      () =>
        new MfaService(prisma, new JwtService({}), fakeConfig({ ...base, NODE_ENV: 'production', MFA_SECRET_ENCRYPTION_KEY: key }) as never)
    );
  });
  it('development_tetap_fallback', () => {
    assert.doesNotThrow(() => new MfaService(prisma, new JwtService({}), fakeConfig({ ...base, NODE_ENV: 'development' }) as never));
  });
});
