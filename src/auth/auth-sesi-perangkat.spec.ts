/**
 * Pengurus tahap 4 (keputusan pemilik 11 Des No. 10): daftar perangkat yang masuk, keluarkan satu perangkat, keluarkan perangkat lain,
 * label perangkat dari user-agent, IP disamarkan, dan pesan galat ganti sandi. Berjalan di rumahpilah_test (migrasi 20261211110000_pengurus_tahap4).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { hashPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeUser } from '../savings/test-support';
import { AuthService } from './auth.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { deviceLabel, maskIp } from './device-context';

const ANDROID = 'Mozilla/5.0 (Linux; Android 13; SM-A346E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const WINDOWS_EDGE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';
const SANDI = 'sandiUji123';

let prisma: PrismaService;
let service: AuthService;
const mail = { isConfigured: true, sendPasswordChangedEmail: async () => undefined };

async function akun() {
  const u = await makeUser(prisma);
  return prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(SANDI) } });
}
const bearer = (t: string) => `Bearer ${t}`;
const isTokens = (r: unknown): r is { accessToken: string; refreshToken: string } => !!r && typeof r === 'object' && 'accessToken' in r;
async function masuk(email: string, ua: string, ip: string) {
  const r = await service.login(email, SANDI, { userAgent: ua, ip });
  assert.ok(isTokens(r));
  return r;
}

describe('Sesi perangkat (Pengurus tahap 4)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new AuthService(
      prisma,
      new JwtService({}),
      fakeConfig({
        JWT_ACCESS_SECRET: 'rahasia-uji-akses',
        JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
        JWT_ACCESS_TTL: '15m',
        JWT_REFRESH_TTL: '7d'
      }) as never,
      mail as never,
      null as never
    );
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('deviceLabel dan maskIp', () => {
    assert.equal(deviceLabel(ANDROID), 'Android · Chrome');
    assert.equal(deviceLabel(WINDOWS_EDGE), 'Windows · Edge');
    assert.equal(
      deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'),
      'iOS · Safari'
    );
    assert.equal(deviceLabel(null), 'Perangkat tidak dikenal');
    assert.equal(maskIp('203.0.113.45'), '203.0.*.*');
    assert.equal(maskIp('::ffff:198.51.100.7'), '198.51.*.*');
    assert.equal(maskIp('2001:db8:85a3::8a2e:370:7334'), '2001:db8::*');
    assert.equal(maskIp(undefined), null);
  });

  it('daftar: dua perangkat, perangkat pemanggil ditandai current, IP samar, tanpa token/IP penuh', async () => {
    const u = await akun();
    const a = await masuk(u.email, ANDROID, '203.0.113.45');
    await masuk(u.email, WINDOWS_EDGE, '198.51.100.7');
    const sidA = service.extractSessionIdFromBearer(bearer(a.accessToken));
    const list = await service.listDeviceSessions(u.id, sidA);
    assert.equal(list.length, 2);
    const cur = list.filter((x) => x.current);
    assert.equal(cur.length, 1);
    assert.equal(cur[0].deviceLabel, 'Android · Chrome');
    assert.equal(cur[0].ipKasar, '203.0.*.*');
    const other = list.find((x) => !x.current);
    assert.equal(other?.deviceLabel, 'Windows · Edge');
    assert.ok(other?.createdAt && other.lastUsedAt);
    assert.ok(!JSON.stringify(list).includes('203.0.113.45'));
  });

  it('refresh mewarisi label perangkat dan id perangkat tetap sama (familyId)', async () => {
    const u = await akun();
    const a = await masuk(u.email, ANDROID, '203.0.113.45');
    const before = await service.listDeviceSessions(u.id, null);
    const next = await service.refresh(a.refreshToken, { userAgent: null, ip: null });
    const after = await service.listDeviceSessions(u.id, service.extractSessionIdFromBearer(bearer(next.accessToken)));
    assert.equal(after.length, 1);
    assert.equal(after[0].id, before[0].id);
    assert.equal(after[0].deviceLabel, 'Android · Chrome');
    assert.equal(after[0].ipKasar, '203.0.*.*');
    assert.equal(after[0].current, true);
  });

  it('keluarkan satu perangkat: refresh perangkat itu gagal, perangkat lain tetap; id orang lain atau tak ada = 404', async () => {
    const u = await akun();
    const orang = await akun();
    const a = await masuk(u.email, ANDROID, '203.0.113.45');
    const b = await masuk(u.email, WINDOWS_EDGE, '198.51.100.7');
    const c = await masuk(orang.email, ANDROID, '192.0.2.9');
    const listU = await service.listDeviceSessions(u.id, service.extractSessionIdFromBearer(bearer(a.accessToken)));
    const listOrang = await service.listDeviceSessions(orang.id, null);
    await assert.rejects(service.revokeDeviceSession(u.id, listOrang[0].id), NotFoundException);
    await assert.rejects(service.revokeDeviceSession(u.id, 'tidak-ada'), NotFoundException);
    // Milik orang lain tidak tersentuh.
    assert.ok(await service.refresh(c.refreshToken));

    const windowsId = listU.find((x) => !x.current)!.id;
    assert.deepEqual(await service.revokeDeviceSession(u.id, windowsId), { revoked: true });
    await assert.rejects(service.refresh(b.refreshToken), UnauthorizedException);
    assert.ok(await service.refresh(a.refreshToken));
    assert.equal((await service.listDeviceSessions(u.id, null)).length, 1);
    const log = await prisma.auditLog.findFirst({ where: { actorId: u.id, action: 'AUTH_DEVICE_SESSION_REVOKED' } });
    assert.ok(log);
    assert.equal(log.komunitasId, null);
    assert.deepEqual(log.diff, { familyId: windowsId, deviceLabel: deviceLabel(WINDOWS_EDGE) });
    assert.equal(await prisma.auditLog.count({ where: { actorId: orang.id } }), 0);
  });

  it('keluar dari perangkat lain: perangkat pemanggil tetap masuk, yang lain dicabut', async () => {
    const u = await akun();
    const a = await masuk(u.email, ANDROID, '203.0.113.45');
    const b = await masuk(u.email, WINDOWS_EDGE, '198.51.100.7');
    const sidA = service.extractSessionIdFromBearer(bearer(a.accessToken));
    assert.deepEqual(await service.revokeOtherDeviceSessions(u.id, sidA), { revokedCount: 1 });
    await assert.rejects(service.refresh(b.refreshToken), UnauthorizedException);
    assert.ok(await service.refresh(a.refreshToken));
    const list = await service.listDeviceSessions(u.id, null);
    assert.equal(list.length, 1);
    const log = await prisma.auditLog.findFirst({ where: { actorId: u.id, action: 'AUTH_OTHER_SESSIONS_REVOKED' } });
    assert.ok(log);
    assert.equal(log.komunitasId, null);
    assert.deepEqual(log.diff, { revokedCount: 1 });
  });

  it('ganti sandi: pesan galat jelas (sandi lama salah, sandi sama, tetap 401/400)', async () => {
    const u = await akun();
    await assert.rejects(
      service.changePassword(u.id, { currentPassword: 'salah-salah', newPassword: 'baruAman456' }),
      (e: Error) => e instanceof UnauthorizedException && e.message === 'Kata sandi saat ini salah'
    );
    await assert.rejects(service.changePassword(u.id, { currentPassword: SANDI, newPassword: SANDI }), (e: Error) =>
      /harus berbeda dari kata sandi saat ini/.test(e.message)
    );
    assert.deepEqual(await service.changePassword(u.id, { currentPassword: SANDI, newPassword: 'baruAman456' }), { changed: true });
  });

  it('DTO ganti sandi: pesan sandi lemah/kosong berbahasa Indonesia', async () => {
    const msgs = async (plain: Record<string, unknown>) =>
      (await validate(plainToInstance(ChangePasswordDto, plain))).flatMap((e) => Object.values(e.constraints ?? {}));
    assert.ok((await msgs({ currentPassword: 'x', newPassword: '123' })).includes('Kata sandi baru minimal 6 karakter'));
    assert.ok((await msgs({ currentPassword: '', newPassword: 'abcdef' })).includes('Kata sandi saat ini wajib diisi'));
  });
});
