/**
 * Pembatas laju jalur tulis Pasar (kirim pesanan dan ubah status): mencegah banjir notifikasi Pengurus lewat kirim-lalu-batal berulang.
 * Mekanismenya sama dengan throttle publik yang sudah dibuktikan 429 di knowledge-public-throttle.spec; di sini dibuktikan pemasangannya.
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ThrottlerGuard } from '@nestjs/throttler';
import { MarketController } from './market.controller';
import { MARKET_WRITE_THROTTLE_LIMIT, MARKET_WRITE_THROTTLE_TTL_MS } from './market-throttle';

const guardsOf = (handler: unknown) => (Reflect.getMetadata('__guards__', handler as object) ?? []) as unknown[];

describe('pembatas laju jalur tulis Pasar', () => {
  it('batas_dan_ttl_tercatat', () => {
    assert.equal(MARKET_WRITE_THROTTLE_LIMIT, 30);
    assert.equal(MARKET_WRITE_THROTTLE_TTL_MS, 60_000);
  });

  it('kirim_pesanan_dan_ubah_status_dibatasi_sedangkan_pembacaan_tidak', () => {
    const proto = MarketController.prototype as unknown as Record<string, unknown>;
    assert.ok(guardsOf(proto.createOrder).includes(ThrottlerGuard), 'kirim pesanan');
    assert.ok(guardsOf(proto.changeStatus).includes(ThrottlerGuard), 'ubah status');
    for (const read of [
      'listProducts',
      'lookupProducts',
      'getProduct',
      'myOrders',
      'getOrder',
      'summary',
      'myProducts',
      'manageProducts',
      'manageOrders'
    ]) {
      assert.ok(!guardsOf(proto[read]).includes(ThrottlerGuard), `${read} tidak dibatasi`);
    }
  });
});
