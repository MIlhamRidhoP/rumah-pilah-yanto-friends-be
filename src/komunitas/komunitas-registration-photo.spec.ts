/**
 * PERBAIKAN-2 (A07): unggah foto pendaftaran komunitas terikat ke pendaftar. POST /komunitas/register mengembalikan
 * `photoUploadToken` (JWT ber-scope khusus, berumur pendek, terikat komunitasId) yang wajib dikirim sebagai
 * `Authorization: Bearer <token>` ke POST /komunitas/register/:komunitasId/upload-photo. Tanpa token yang sah, berkas tidak
 * disimpan sama sekali. Diuji lewat controller dengan KomunitasService dan AuthService nyata; media dan surel dipalsukan.
 * Berjalan di rumahpilah_test.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas } from '../savings/test-support';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

const SECRET = 'rahasia-uji-akses';
const config = fakeConfig({
  JWT_ACCESS_SECRET: SECRET,
  JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d'
});

let prisma: PrismaService;
let service: KomunitasService;
let controller: KomunitasController;
const jwt = new JwtService({});
const saved: string[] = [];
const registeredKomunitas: string[] = [];

const media = {
  saveUpload: async (_file: unknown, folder: string, entityId: string) => {
    const url = `http://localhost:3333/uploads/${folder}/${entityId}/${randomUUID()}.png`;
    saved.push(url);
    return { url, key: url };
  }
};
const mail = { isConfigured: true, sendVerificationEmail: async () => undefined, sendOtpEmail: async () => undefined };
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const file = { mimetype: 'image/png', originalname: 'foto.png', size: VALID_PNG.length, buffer: VALID_PNG } as Express.Multer.File;
const bearer = (token: string) => `Bearer ${token}`;

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, jwt, config as never, mail as never, null as never);
  service = new KomunitasService(
    prisma,
    auth,
    { notify: async () => undefined } as never,
    {
      syncCatalogWithFacilities: async () => undefined
    } as never
  );
  controller = new KomunitasController(service, media as never);
});
after(async () => {
  const memberships = await prisma.komunitasMembership.findMany({
    where: { komunitasId: { in: registeredKomunitas } },
    select: { userId: true }
  });
  await prisma.komunitas.updateMany({ where: { id: { in: registeredKomunitas } }, data: { contactMembershipId: null } });
  await prisma.komunitas.deleteMany({ where: { id: { in: registeredKomunitas } } });
  await prisma.user.deleteMany({ where: { id: { in: memberships.map((m) => m.userId) } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function register() {
  const s = randomUUID().slice(0, 8);
  const result = await service.register({
    komunitasName: `Komunitas Uji ${s}`,
    kecamatan: 'Uji',
    kelurahan: 'Uji',
    address: 'Alamat uji',
    contactName: `Pengurus ${s}`,
    contactPhone: `0819${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    email: `daftar-${s}@example.test`,
    password: 'sandiUji123',
    facilities: []
  });
  registeredKomunitas.push(result.id);
  return result;
}

const photoOf = async (id: string) => (await prisma.komunitas.findUniqueOrThrow({ where: { id } })).photoUrl;

describe('A07: unggah foto pendaftaran komunitas wajib token pendaftar', () => {
  it('pendaftaran_mengembalikan_token_unggah_dan_token_itu_bisa_dipakai', async () => {
    const created = await register();
    assert.equal(typeof created.photoUploadToken, 'string', 'respons pendaftaran memuat photoUploadToken');

    const { url } = await controller.uploadRegistrationPhoto(created.id, file, bearer(created.photoUploadToken));
    assert.equal(await photoOf(created.id), url);
  });

  it('tanpa_token_ditolak_dan_berkas_tidak_disimpan', async () => {
    const created = await register();
    const before = saved.length;
    await assert.rejects(controller.uploadRegistrationPhoto(created.id, file, undefined), UnauthorizedException);
    await assert.rejects(controller.uploadRegistrationPhoto(created.id, file, 'Bearer '), UnauthorizedException);
    await assert.rejects(controller.uploadRegistrationPhoto(created.id, file, 'token-asal'), UnauthorizedException);
    assert.equal(saved.length, before, 'tidak ada berkas yang tersimpan');
    assert.equal(await photoOf(created.id), null);
  });

  it('token_untuk_komunitas_lain_ditolak', async () => {
    const a = await register();
    const b = await register();
    await assert.rejects(controller.uploadRegistrationPhoto(b.id, file, bearer(a.photoUploadToken)), UnauthorizedException);
    assert.equal(await photoOf(b.id), null);
  });

  it('token_akses_biasa_token_reset_dan_token_kedaluwarsa_ditolak', async () => {
    const created = await register();
    const userId = (await prisma.komunitasMembership.findFirstOrThrow({ where: { komunitasId: created.id } })).userId;
    const exp = Math.floor(Date.now() / 1000) - 10;
    const tokens = [
      jwt.sign({ sub: userId, tokenVersion: 0, user: { id: userId } }, { secret: SECRET, expiresIn: '15m' }),
      jwt.sign({ sub: userId, scope: 'password_reset', tokenVersion: 0 }, { secret: SECRET, expiresIn: '10m' }),
      jwt.sign({ sub: userId, scope: 'komunitas_photo_upload', komunitasId: created.id, exp }, { secret: SECRET }),
      jwt.sign({ sub: userId, scope: 'komunitas_photo_upload', komunitasId: created.id }, { secret: 'rahasia-lain', expiresIn: '15m' })
    ];
    for (const token of tokens) {
      await assert.rejects(controller.uploadRegistrationPhoto(created.id, file, bearer(token)), UnauthorizedException);
    }
    assert.equal(await photoOf(created.id), null);
  });

  it('komunitas_yang_sudah_tidak_PENDING_ditolak_walau_token_sah', async () => {
    const created = await register();
    await prisma.komunitas.update({ where: { id: created.id }, data: { verificationStatus: 'APPROVED' } });
    const before = saved.length;
    await assert.rejects(controller.uploadRegistrationPhoto(created.id, file, bearer(created.photoUploadToken)), BadRequestException);
    assert.equal(saved.length, before, 'berkas tidak disimpan');
  });

  it('komunitas_lama_tanpa_token_tetap_tidak_bisa_diubah', async () => {
    const k = await makeKomunitas(prisma);
    await assert.rejects(controller.uploadRegistrationPhoto(k.id, file, undefined), UnauthorizedException);
  });

  it('token_unggah_tidak_berlaku_sebagai_token_akses', async () => {
    const created = await register();
    const payload = jwt.verify(created.photoUploadToken, { secret: SECRET });
    const strategy = new JwtStrategy(config as never, prisma);
    await assert.rejects(strategy.validate(payload), UnauthorizedException);
  });

  it('No44_berkas_non_gambar_berekstensi_jpg_ditolak_dan_tidak_disimpan', async () => {
    const created = await register();
    const before = saved.length;
    const fakeJpg = {
      mimetype: 'image/jpeg',
      originalname: 'palsu.jpg',
      size: 40,
      buffer: Buffer.from('<html><script>alert(1)</script></html>')
    } as Express.Multer.File;
    await assert.rejects(controller.uploadRegistrationPhoto(created.id, fakeJpg, bearer(created.photoUploadToken)), BadRequestException);
    assert.equal(saved.length, before, 'berkas non-gambar tidak boleh disimpan');
    assert.equal(await photoOf(created.id), null);

    // JPEG asli (magic bytes FF D8 FF) tetap diterima.
    const validJpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const validJpg = {
      mimetype: 'image/jpeg',
      originalname: 'asli.jpg',
      size: validJpgBuf.length,
      buffer: validJpgBuf
    } as Express.Multer.File;
    const { url } = await controller.uploadRegistrationPhoto(created.id, validJpg, bearer(created.photoUploadToken));
    assert.equal(await photoOf(created.id), url);
  });
});
