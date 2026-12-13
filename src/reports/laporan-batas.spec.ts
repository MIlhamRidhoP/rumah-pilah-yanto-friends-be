/**
 * PERBAIKAN-11 (C15): `months` di GET /reports/trend dibatasi (1-24, bawaan 6). Sebelumnya angka apa pun diteruskan (mis. 100000 bulan
 * = memindai seluruh tabel, NaN = Invalid Date). Tanpa database. Jalankan: pnpm exec tsx --test src/reports/laporan-batas.spec.ts
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReportsController } from './reports.controller';
import type { ReportsService } from './reports.service';

function controllerSpy() {
  const calls: { granularity: string; months: number }[] = [];
  const service = {
    getTrend: async (granularity: string, months: number) => {
      calls.push({ granularity, months });
      return [];
    }
  } as unknown as ReportsService;
  return { controller: new ReportsController(service), calls };
}

describe('C15 batas months laporan tren', () => {
  it('nilai wajar diteruskan apa adanya', async () => {
    const { controller, calls } = controllerSpy();
    await controller.trend('month', '2');
    assert.deepEqual(calls[0], { granularity: 'month', months: 2 });
  });

  it('terlalu besar dibatasi 24, nol/negatif menjadi 1', async () => {
    const { controller, calls } = controllerSpy();
    await controller.trend('month', '100000');
    await controller.trend('month', '0');
    await controller.trend('month', '-5');
    assert.deepEqual(
      calls.map((c) => c.months),
      [24, 1, 1]
    );
  });

  it('bukan angka memakai bawaan 6; pecahan dibulatkan ke bawah', async () => {
    const { controller, calls } = controllerSpy();
    await controller.trend('month', 'abc');
    await controller.trend('month', '3.7');
    assert.deepEqual(
      calls.map((c) => c.months),
      [6, 3]
    );
  });
});
