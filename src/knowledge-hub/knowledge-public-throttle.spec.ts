/**
 * PR3-FIX Task 4: pembatas laju hanya untuk /api/public/*. Murni: tanpa database (service diganti stub), memakai aplikasi Nest sungguhan
 * dan permintaan HTTP sungguhan ke port acak di localhost.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { KnowledgeHubController } from './knowledge-hub.controller';
import { KnowledgeHubService } from './knowledge-hub.service';
import { KnowledgePublicController } from './knowledge-public.controller';
import { PUBLIC_THROTTLE_LIMIT, PUBLIC_THROTTLE_TTL_MS, publicThrottlerModule } from './public-throttle';

/** Stand-in untuk endpoint terautentikasi: sama seperti aslinya, TANPA ThrottlerGuard. */
@Controller('knowledge-hub/articles')
class FakeAuthedController {
  @Get()
  list() {
    return { ok: true };
  }
}

const stubService = {
  publicList: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
  publicFindBySlug: async () => ({ slug: 'x' })
};

@Module({
  imports: [publicThrottlerModule()],
  controllers: [KnowledgePublicController, FakeAuthedController],
  providers: [{ provide: KnowledgeHubService, useValue: stubService }]
})
class TestModule {}

describe('pembatas laju /api/public/*', () => {
  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let base: string;

  before(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    await app.close();
  });

  it('batas_dan_ttl_tercatat', () => {
    assert.equal(PUBLIC_THROTTLE_LIMIT, 120);
    assert.equal(PUBLIC_THROTTLE_TTL_MS, 60_000);
  });

  it('permintaan_melewati_batas_pada_endpoint_publik_mendapat_429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < PUBLIC_THROTTLE_LIMIT + 5; i += 1) {
      statuses.push((await fetch(`${base}/public/knowledge`)).status);
    }
    assert.ok(
      statuses.slice(0, PUBLIC_THROTTLE_LIMIT).every((s) => s === 200),
      `sampai batas: 200 (${[...new Set(statuses)].join(',')})`
    );
    assert.ok(
      statuses.slice(PUBLIC_THROTTLE_LIMIT).every((s) => s === 429),
      `melewati batas: 429 (${statuses.slice(-6).join(',')})`
    );
    assert.ok((await fetch(`${base}/public/knowledge`)).headers.get('retry-after'), 'Retry-After diberikan saat diblokir');
  });

  it('detail_dibatasi_dengan_hitungan_sendiri_per_rute', async () => {
    // Hitungan per rute: daftar yang sudah diblokir tidak menghabiskan jatah detail.
    const statuses: number[] = [];
    for (let i = 0; i < PUBLIC_THROTTLE_LIMIT + 3; i += 1) statuses.push((await fetch(`${base}/public/knowledge/apa-saja`)).status);
    assert.ok(
      statuses.slice(0, PUBLIC_THROTTLE_LIMIT).every((s) => s === 200),
      `detail sampai batas: 200 (${[...new Set(statuses)].join(',')})`
    );
    assert.ok(
      statuses.slice(PUBLIC_THROTTLE_LIMIT).every((s) => s === 429),
      'detail melewati batas: 429'
    );
  });

  it('endpoint_terautentikasi_tidak_terpengaruh_walau_publik_sudah_diblokir', async () => {
    assert.equal((await fetch(`${base}/public/knowledge`)).status, 429, 'prasyarat: IP ini sudah diblokir di jalur publik');
    for (let i = 0; i < PUBLIC_THROTTLE_LIMIT + 30; i += 1) {
      assert.equal((await fetch(`${base}/knowledge-hub/articles`)).status, 200, `permintaan ${i + 1}`);
    }
  });

  it('pembatas_terpasang_hanya_pada_pengontrol_publik_bukan_pada_pengontrol_terautentikasi', () => {
    const guardsOf = (target: object) => (Reflect.getMetadata('__guards__', target) ?? []) as unknown[];
    assert.ok(guardsOf(KnowledgePublicController).includes(ThrottlerGuard), 'publik: ThrottlerGuard');
    assert.ok(!guardsOf(KnowledgeHubController).includes(ThrottlerGuard), 'terautentikasi: tanpa ThrottlerGuard');
  });
});
