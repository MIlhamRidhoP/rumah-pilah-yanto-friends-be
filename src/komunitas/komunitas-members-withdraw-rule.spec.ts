/**
 * Daftar anggota komunitas memuat withdrawRule (chip "Baru").
 * Berjalan di rumahpilah_test. Jalankan: pnpm exec tsx --test src/komunitas/komunitas-members-withdraw-rule.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KOMUNITAS_ROLES_KEY } from '../common/decorators/komunitas-role.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import { KomunitasController } from './komunitas.controller';
import { cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;

describe('KomunitasService.listMembers withdrawRule', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new KomunitasService(prisma, null as never, null as never, null as never);
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('hitung_setoran_verified_per_anggota_baru_lama_dan_syarat_nol', async () => {
    const k = await makeKomunitas(prisma, 3);
    const petugas = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'PETUGAS');
    const baru = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    const cukup = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    const lama = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: lama.id }, data: { withdrawExempt: true } });

    const dep = (m: string, status: 'VERIFIED' | 'SUBMITTED' | 'REJECTED') =>
      makeDeposit(prisma, { komunitasId: k.id, petugasMembershipId: petugas.id, anggotaMembershipId: m, status });
    await dep(baru.id, 'VERIFIED');
    await dep(baru.id, 'SUBMITTED');
    await dep(baru.id, 'REJECTED');
    for (let i = 0; i < 3; i++) await dep(cukup.id, 'VERIFIED');
    const hapus = await dep(cukup.id, 'VERIFIED');
    await prisma.wasteTransaction.update({ where: { id: hapus.id }, data: { deletedAt: new Date() } });

    const res = await service.listMembers(k.id, 'ANGGOTA');
    const by = new Map(res.items.map((i) => [i.id, i.withdrawRule]));
    assert.deepEqual(by.get(baru.id), { isNewMember: true, verifiedDeposits: 1, minDeposits: 3 });
    assert.deepEqual(by.get(cukup.id), { isNewMember: false, verifiedDeposits: 3, minDeposits: 3 });
    assert.deepEqual(by.get(lama.id), { isNewMember: false, verifiedDeposits: 0, minDeposits: 3 });
    // Saldo tabungan ikut dikirim sejak Pengurus tahap 5 (rute hanya untuk staf); di sini tidak ada buku tabungan, jadi 0.
    assert.ok(res.items.every((i) => i.balance === 0));

    await prisma.komunitas.update({ where: { id: k.id }, data: { withdrawMinDeposits: 0 } });
    const nol = await service.listMembers(k.id, 'ANGGOTA');
    assert.equal(nol.items.find((i) => i.id === baru.id)?.withdrawRule.isNewMember, false, 'syarat 0 = tanpa syarat');
  });

  it('rute_daftar_anggota_dan_tanda_dicek_hanya_pengurus_dan_petugas', () => {
    const proto = KomunitasController.prototype;
    for (const h of [proto.listMembers, proto.markWeighSessionChecked, proto.unmarkWeighSessionChecked]) {
      const roles = Reflect.getMetadata(KOMUNITAS_ROLES_KEY, h) as string[];
      assert.deepEqual([...roles].sort(), ['PENGURUS', 'PETUGAS']);
    }
  });
});
