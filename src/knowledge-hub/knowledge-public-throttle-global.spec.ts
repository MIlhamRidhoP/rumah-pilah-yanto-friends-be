/**
 * ThrottlerModule itu @Global: bila banyak modul memanggil forRoot (public, auth, market, media) opsi bawaan yang dipakai guard bisa milik
 * modul LAIN. Dulu /api/public/knowledge kena batas login (429 setelah 10 permintaan, seharusnya 120). Tes ini memasang SEMUA modul throttler
 * sekaligus seperti di aplikasi sungguhan, lalu membuktikan tiap rute hanya kena batasnya sendiri: publik 30x -> 0x 429, login salah ke-11 -> 429.
 * Tanpa database (service dipalsukan), HTTP sungguhan ke port acak.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Module, UnauthorizedException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { authThrottlerModule, AUTH_THROTTLE } from '../auth/auth-throttle';
import { AuthController } from '../auth/auth.controller';
import { AuthService } from '../auth/auth.service';
import { marketThrottlerModule } from '../market/market-throttle';
import { mediaThrottlerModule } from '../media/media-throttle';
import { KnowledgeHubService } from './knowledge-hub.service';
import { KnowledgePublicController } from './knowledge-public.controller';
import { publicThrottlerModule, PUBLIC_THROTTLE_LIMIT } from './public-throttle';

const stubService = {
  publicList: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
  publicFindBySlug: async () => ({ slug: 'x' })
};
const stubAuth = {
  login: async () => {
    throw new UnauthorizedException('Email atau sandi salah');
  }
};

// Urutan impor sengaja public DULU, auth TERAKHIR (yang terakhir menang sebagai opsi global): kasus yang memunculkan bug.
@Module({
  imports: [publicThrottlerModule(), marketThrottlerModule(), mediaThrottlerModule(), authThrottlerModule()],
  controllers: [KnowledgePublicController, AuthController],
  providers: [
    { provide: KnowledgeHubService, useValue: stubService },
    { provide: AuthService, useValue: stubAuth }
  ]
})
class TestModule {}

describe('throttler global tidak bentrok antar modul', () => {
  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let base: string;
  before(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  after(async () => {
    await app.close();
  });

  it('publik_30_permintaan_daftar_dan_30_detail_tanpa_429', async () => {
    const hasil: number[] = [];
    for (let i = 0; i < 30; i += 1) hasil.push((await fetch(`${base}/public/knowledge`)).status);
    for (let i = 0; i < 30; i += 1) hasil.push((await fetch(`${base}/public/knowledge/apa-saja`)).status);
    assert.equal(hasil.filter((s) => s === 429).length, 0, `ditemukan 429: ${[...new Set(hasil)].join(',')}`);
  });

  it('publik_tetap_dibatasi_120', async () => {
    let ke429 = -1;
    for (let i = 0; i < PUBLIC_THROTTLE_LIMIT + 5; i += 1) {
      if ((await fetch(`${base}/public/knowledge/apa-saja`)).status === 429) {
        ke429 = i + 1;
        break;
      }
    }
    // Rute detail sudah terpakai 30 pada tes sebelumnya (hitungan per rute): sisa jatah 90, jadi permintaan ke-91 yang diblokir.
    assert.equal(ke429, PUBLIC_THROTTLE_LIMIT - 30 + 1);
  });

  it('login_salah_ke_11_dari_email_sama_tetap_429', async () => {
    const kirim = () =>
      fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'x@y.test', password: 'salah-salah' })
      });
    const hasil: number[] = [];
    for (let i = 0; i < AUTH_THROTTLE.login.limit + 1; i += 1) hasil.push((await kirim()).status);
    assert.ok(
      hasil.slice(0, AUTH_THROTTLE.login.limit).every((s) => s === 401),
      `10 pertama 401: ${hasil.join(',')}`
    );
    assert.equal(hasil[AUTH_THROTTLE.login.limit], 429);
  });
});
