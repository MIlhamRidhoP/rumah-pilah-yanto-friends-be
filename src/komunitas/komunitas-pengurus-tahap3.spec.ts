/**
 * Pengurus tahap 3 (keputusan pemilik 11 Des): atur ulang sandi oleh Pengurus, nonaktifkan dengan alasan + pratinjau dampak,
 * keluarkan (alasan wajib, tolak bila saldo), info "n dari N" di daftar anggota, ubah peran, tolak permintaan bergabung dengan alasan.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:pengurus-tahap3 (lewat pembungkus uji)
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { verifyPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { RemoveMemberDto } from './dto/remove-member.dto';
import { ResolveJoinRequestDto } from './dto/resolve-join-request.dto';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { UpdateMemberStatusDto } from './dto/update-member-status.dto';
import { KomunitasService } from './komunitas.service';

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
let prisma: PrismaService;
let service: KomunitasService;
const invalidated: string[] = [];
const sent: { userId: string; title: string; body: string }[] = [];
const requestIds: string[] = [];
const auth = {
  invalidateSessions: async (userId: string) => {
    invalidated.push(userId);
  }
};
const notifications = {
  notify: async (userId: string, _type: string, title: string, body: string) => {
    sent.push({ userId, title, body });
  }
};

async function member(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

async function saldo(membershipId: string, amount: number) {
  await prisma.savingsLedgerEntry.create({ data: { membershipId, type: 'SALDO_AWAL', amount, balanceAfter: amount } });
}

async function errors<T extends object>(cls: new () => T, plain: Record<string, unknown>) {
  const errs = await validate(plainToInstance(cls, plain));
  return errs.flatMap((e) => Object.values(e.constraints ?? {}));
}

describe('Pengurus tahap 3', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new KomunitasService(prisma, auth as never, notifications as never, null as never);
  });
  after(async () => {
    await prisma.savingsWithdrawalRequest.deleteMany({ where: { id: { in: requestIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('atur ulang sandi', () => {
    it('berhasil: sandi sementara sekali, wajib ganti, sesi dicabut, audit, notifikasi', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const target = await member(k.id, 'ANGGOTA');
      sent.length = 0;
      invalidated.length = 0;
      const res = await service.resetMemberPassword(k.id, target.m.id, pengurus.auth);
      assert.equal(res.mustChangePassword, true);
      assert.equal(res.userId, target.user.id);
      assert.ok(res.temporaryPassword.length >= 10);
      const u = await prisma.user.findUniqueOrThrow({ where: { id: target.user.id } });
      assert.equal(u.mustChangePassword, true);
      assert.equal(verifyPassword(res.temporaryPassword, u.passwordHash), true);
      assert.deepEqual(invalidated, [target.user.id]);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'KOMUNITAS_MEMBER_PASSWORD_RESET', entityId: target.m.id }
      });
      assert.equal(audit.komunitasId, k.id);
      assert.equal(audit.actorId, pengurus.user.id);
      assert.equal(JSON.stringify(audit.diff).includes(res.temporaryPassword), false);
      const n = sent.find((x) => x.userId === target.user.id);
      assert.ok(n);
      assert.equal(n.body.includes(res.temporaryPassword), false);
    });

    it('Petugas juga boleh jadi target', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      assert.equal((await service.resetMemberPassword(k.id, petugas.m.id, pengurus.auth)).mustChangePassword, true);
    });

    it('ditolak: sakelar mati, bukan Pengurus, sesama Pengurus, diri sendiri, komunitas lain, akun nonaktif, akun juga Pengurus', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const pengurus2 = await member(k.id, 'PENGURUS');
      const anggota = await member(k.id, 'ANGGOTA');
      const petugas = await member(k.id, 'PETUGAS');
      await assert.rejects(service.resetMemberPassword(k.id, anggota.m.id, petugas.auth), ForbiddenException);
      await assert.rejects(service.resetMemberPassword(k.id, pengurus2.m.id, pengurus.auth), ForbiddenException);
      await assert.rejects(service.resetMemberPassword(k.id, pengurus.m.id, pengurus.auth), BadRequestException);
      const other = await makeKomunitas(prisma, 12);
      const foreign = await member(other.id, 'ANGGOTA');
      await assert.rejects(service.resetMemberPassword(k.id, foreign.m.id, pengurus.auth), NotFoundException);
      await prisma.user.update({ where: { id: anggota.user.id }, data: { status: 'INACTIVE' } });
      await assert.rejects(service.resetMemberPassword(k.id, anggota.m.id, pengurus.auth), BadRequestException);
      await prisma.user.update({ where: { id: anggota.user.id }, data: { status: 'DELETED' } });
      await assert.rejects(service.resetMemberPassword(k.id, anggota.m.id, pengurus.auth), BadRequestException);
      // Akun anggota ini juga Pengurus di komunitas lain: tidak boleh diambil alih lewat keanggotaan ANGGOTA.
      const dual = await member(k.id, 'ANGGOTA');
      const dualOther = await makeMembership(prisma, dual.user.id, other.id, 'PENGURUS');
      assert.ok(dualOther.id);
      await assert.rejects(service.resetMemberPassword(k.id, dual.m.id, pengurus.auth), ForbiddenException);
    });

    it('sakelar pengurusCanResetPassword: bawaan true, mati -> 403 pesan jelas, DTO, detail komunitas', async () => {
      const k = await makeKomunitas(prisma, 12);
      assert.equal(k.pengurusCanResetPassword, true);
      const pengurus = await member(k.id, 'PENGURUS');
      const target = await member(k.id, 'ANGGOTA');
      const detail = await service.findOneForViewer(k.id, pengurus.auth);
      assert.equal((detail as { pengurusCanResetPassword?: boolean }).pengurusCanResetPassword, true);
      await service.update(k.id, { pengurusCanResetPassword: false } as never, pengurus.user.id);
      await assert.rejects(service.resetMemberPassword(k.id, target.m.id, pengurus.auth), (e: unknown) => {
        assert.ok(e instanceof ForbiddenException);
        assert.match((e as Error).message, /dimatikan/);
        return true;
      });
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { komunitasId: k.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' } });
      assert.deepEqual((audit.diff as Record<string, unknown>).pengurusCanResetPassword, { from: true, to: false });
      assert.equal((await errors(UpdateKomunitasDto, { pengurusCanResetPassword: true })).length, 0);
      assert.ok((await errors(UpdateKomunitasDto, { pengurusCanResetPassword: 'ya' })).length > 0);
    });
  });

  describe('nonaktifkan anggota', () => {
    it('DTO: alasan wajib 1..300 dengan satu pesan galat; ACTIVE tanpa alasan boleh', async () => {
      const msgs = [
        ...(await errors(UpdateMemberStatusDto, { status: 'INACTIVE' })),
        ...(await errors(UpdateMemberStatusDto, { status: 'INACTIVE', reason: '   ' })),
        ...(await errors(UpdateMemberStatusDto, { status: 'INACTIVE', reason: 'x'.repeat(301) }))
      ];
      assert.equal(msgs.length, 3);
      assert.equal(new Set(msgs).size, 1);
      assert.equal((await errors(UpdateMemberStatusDto, { status: 'INACTIVE', reason: 'Pindah rumah' })).length, 0);
      assert.equal((await errors(UpdateMemberStatusDto, { status: 'ACTIVE' })).length, 0);
    });

    it('pratinjau dampak: saldo, setoran menunggu, pencairan menunggu, canDeactivate', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const anggota = await member(k.id, 'ANGGOTA');
      await saldo(anggota.m.id, 25000);
      await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: anggota.m.id,
        status: 'SUBMITTED'
      });
      await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: anggota.m.id,
        status: 'VERIFIED'
      });
      let impact = await service.deactivationImpact(k.id, anggota.m.id);
      assert.deepEqual(impact, {
        membershipId: anggota.m.id,
        balance: 25000,
        pendingDeposits: 1,
        pendingWithdrawals: 0,
        canDeactivate: true
      });
      const req = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: anggota.m.id, komunitasId: k.id, amount: 10000, requestedById: anggota.user.id }
      });
      requestIds.push(req.id);
      impact = await service.deactivationImpact(k.id, anggota.m.id);
      assert.equal(impact.pendingWithdrawals, 1);
      assert.equal(impact.canDeactivate, false);
      assert.match(impact.reason ?? '', /pengajuan pencairan/);
      const other = await makeKomunitas(prisma, 12);
      await assert.rejects(service.deactivationImpact(other.id, anggota.m.id), NotFoundException);
      assert.ok(pengurus.m.id);
    });

    it('nonaktif: ditolak bila ada pencairan menunggu; saldo > 0 boleh; alasan, audit, notifikasi; aktifkan kembali membersihkan', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const anggota = await member(k.id, 'ANGGOTA');
      await saldo(anggota.m.id, 40000);
      await assert.rejects(
        service.updateMemberStatus(k.id, anggota.m.id, { status: 'INACTIVE' } as never, pengurus.auth),
        (e: unknown) => e instanceof BadRequestException && /Alasan nonaktif/.test((e as Error).message)
      );
      const req = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: anggota.m.id, komunitasId: k.id, amount: 10000, requestedById: anggota.user.id }
      });
      requestIds.push(req.id);
      await assert.rejects(
        service.updateMemberStatus(k.id, anggota.m.id, { status: 'INACTIVE', reason: 'Pindah' }, pengurus.auth),
        /pengajuan pencairan yang menunggu/
      );
      await prisma.savingsWithdrawalRequest.update({ where: { id: req.id }, data: { status: 'REJECTED' } });
      sent.length = 0;
      await service.updateMemberStatus(k.id, anggota.m.id, { status: 'INACTIVE', reason: '  Pindah kota  ' }, pengurus.auth);
      const row = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: anggota.m.id } });
      assert.equal(row.status, 'INACTIVE');
      assert.equal(row.deactivatedReason, 'Pindah kota');
      assert.equal(row.deactivatedById, pengurus.user.id);
      assert.ok(row.deactivatedAt);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'KOMUNITAS_MEMBER_STATUS_CHANGED', entityId: anggota.m.id }
      });
      assert.equal((audit.diff as { reason?: string }).reason, 'Pindah kota');
      assert.ok(sent.some((n) => n.userId === anggota.user.id && n.body.includes('Pindah kota')));
      // Saldo tetap tersimpan.
      assert.equal((await service.deactivationImpact(k.id, anggota.m.id)).balance, 40000);
      await service.updateMemberStatus(k.id, anggota.m.id, { status: 'ACTIVE' }, pengurus.auth);
      const back = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: anggota.m.id } });
      assert.equal(back.deactivatedReason, null);
      assert.equal(back.deactivatedAt, null);
    });
  });

  describe('keluarkan anggota', () => {
    it('DTO: alasan wajib dengan satu pesan galat', async () => {
      const msgs = [
        ...(await errors(RemoveMemberDto, {})),
        ...(await errors(RemoveMemberDto, { reason: '' })),
        ...(await errors(RemoveMemberDto, { reason: 'x'.repeat(301) }))
      ];
      assert.equal(msgs.length, 3);
      assert.equal(new Set(msgs).size, 1);
      assert.equal((await errors(RemoveMemberDto, { reason: 'Data ganda' })).length, 0);
    });

    it('ditolak selama saldo > 0 (pesan menyebut saldo); boleh saat nol dengan audit dan notifikasi', async () => {
      const k = await makeKomunitas(prisma, 12);
      const pengurus = await member(k.id, 'PENGURUS');
      const anggota = await member(k.id, 'ANGGOTA');
      await saldo(anggota.m.id, 12500);
      await assert.rejects(service.removeMember(k.id, anggota.m.id, pengurus.auth, 'Data ganda'), (e: unknown) => {
        assert.ok(e instanceof BadRequestException);
        assert.match((e as Error).message, /saldo tabungan Rp\s?12\.500/);
        return true;
      });
      const bersih = await member(k.id, 'ANGGOTA');
      sent.length = 0;
      await assert.rejects(service.removeMember(k.id, bersih.m.id, pengurus.auth, '  '), BadRequestException);
      await service.removeMember(k.id, bersih.m.id, pengurus.auth, 'Data ganda');
      assert.equal(await prisma.komunitasMembership.count({ where: { id: bersih.m.id } }), 0);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'KOMUNITAS_MEMBER_REMOVED', entityId: bersih.m.id } });
      assert.equal((audit.diff as { reason?: string }).reason, 'Data ganda');
      assert.ok(sent.some((n) => n.userId === bersih.user.id && n.body.includes('Data ganda')));
    });
  });

  describe('daftar anggota "n dari N"', () => {
    it('mengembalikan withdrawExempt, verifiedDepositCount, withdrawMinDeposits (juga untuk anggota lama)', async () => {
      const k = await makeKomunitas(prisma, 12);
      const petugas = await member(k.id, 'PETUGAS');
      const baru = await member(k.id, 'ANGGOTA');
      const lama = await member(k.id, 'ANGGOTA');
      await prisma.komunitasMembership.update({ where: { id: lama.m.id }, data: { withdrawExempt: true } });
      for (let i = 0; i < 3; i++) {
        await makeDeposit(prisma, {
          komunitasId: k.id,
          petugasMembershipId: petugas.m.id,
          anggotaMembershipId: baru.m.id,
          status: 'VERIFIED'
        });
      }
      await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: baru.m.id,
        status: 'SUBMITTED'
      });
      await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: lama.m.id,
        status: 'VERIFIED'
      });
      const list = await service.listMembers(k.id, 'ANGGOTA');
      const b = list.items.find((i) => i.id === baru.m.id)!;
      const l = list.items.find((i) => i.id === lama.m.id)!;
      assert.equal(b.verifiedDepositCount, 3);
      assert.equal(b.withdrawMinDeposits, 12);
      assert.equal(b.withdrawExempt, false);
      assert.equal(b.withdrawRule.isNewMember, true);
      assert.equal(l.withdrawExempt, true);
      assert.equal(l.verifiedDepositCount, 1);
      assert.equal(l.withdrawRule.isNewMember, false);
    });
  });

  describe('ubah peran', () => {
    it('DTO peran valid', async () => {
      assert.equal((await errors(UpdateMemberRoleDto, { role: 'PETUGAS' })).length, 0);
      assert.ok((await errors(UpdateMemberRoleDto, { role: 'ADMIN' })).length > 0);
    });

    it('naik ANGGOTA -> PETUGAS -> PENGURUS, turun ke ANGGOTA; respons peran tertinggi; saldo tetap di ANGGOTA', async () => {
      const k = await makeKomunitas(prisma, 12);
      await prisma.komunitas.update({ where: { id: k.id }, data: { maxPengurus: null, maxPetugas: null } });
      const pengurus = await member(k.id, 'PENGURUS');
      const pengurus2 = await member(k.id, 'PENGURUS');
      // Petugas lain agar menurunkan target tidak melanggar aturan "Petugas terakhir".
      await member(k.id, 'PETUGAS');
      const target = await member(k.id, 'ANGGOTA');
      await saldo(target.m.id, 7000);
      sent.length = 0;
      let r = await service.changeMemberRole(k.id, target.m.id, { role: 'PETUGAS', reason: 'Dipercaya' }, pengurus.auth);
      assert.equal(r.role, 'PETUGAS');
      assert.equal(r.previousRole, 'ANGGOTA');
      assert.notEqual(r.membershipId, target.m.id);
      assert.ok(sent.some((n) => n.userId === target.user.id && n.body.includes('Dipercaya')));
      r = await service.changeMemberRole(k.id, r.membershipId, { role: 'PENGURUS' }, pengurus.auth);
      assert.equal(r.role, 'PENGURUS');
      r = await service.changeMemberRole(k.id, r.membershipId, { role: 'ANGGOTA' }, pengurus.auth);
      assert.equal(r.role, 'ANGGOTA');
      assert.equal(r.membershipId, target.m.id);
      const rows = await prisma.komunitasMembership.findMany({ where: { userId: target.user.id, komunitasId: k.id } });
      for (const row of rows) {
        if (row.role !== 'ANGGOTA') assert.equal(row.status, 'INACTIVE', `peran ${row.role} harus nonaktif`);
      }
      assert.equal(rows.find((x) => x.role === 'ANGGOTA')!.status, 'ACTIVE');
      assert.equal((await service.deactivationImpact(k.id, target.m.id)).balance, 7000);
      const audits = await prisma.auditLog.count({ where: { komunitasId: k.id, action: 'KOMUNITAS_MEMBER_ROLE_CHANGED' } });
      assert.equal(audits, 3);
      assert.ok(pengurus2.m.id);
      // Naik lagi memakai ulang baris lama (tanpa membuat baris ganda).
      await service.changeMemberRole(k.id, target.m.id, { role: 'PETUGAS' }, pengurus.auth);
      assert.equal(await prisma.komunitasMembership.count({ where: { userId: target.user.id, komunitasId: k.id, role: 'PETUGAS' } }), 1);
    });

    it('ditolak: diri sendiri, peran sama, bukan Pengurus, kuota penuh, Pengurus/Petugas terakhir', async () => {
      const k = await makeKomunitas(prisma, 12);
      await prisma.komunitas.update({ where: { id: k.id }, data: { maxPetugas: 1 } });
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const anggota = await member(k.id, 'ANGGOTA');
      await assert.rejects(service.changeMemberRole(k.id, pengurus.m.id, { role: 'ANGGOTA' }, pengurus.auth), /sendiri/);
      await assert.rejects(service.changeMemberRole(k.id, anggota.m.id, { role: 'ANGGOTA' }, pengurus.auth), BadRequestException);
      await assert.rejects(service.changeMemberRole(k.id, anggota.m.id, { role: 'PETUGAS' }, petugas.auth), ForbiddenException);
      await assert.rejects(service.changeMemberRole(k.id, anggota.m.id, { role: 'PETUGAS' }, pengurus.auth), ConflictException);
      // Pengurus tahap 4 (11 Des No. 6): Petugas terakhir kini boleh diturunkan selama masih ada Pengurus aktif (Pengurus dihitung pencatat);
      // aturan baru diuji di komunitas-pengurus-tahap4.spec.ts. Penolakan "Petugas terakhir" tidak lagi berlaku di sini.
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      await assert.rejects(
        service.changeMemberRole(k.id, pengurus.m.id, { role: 'ANGGOTA', reason: 'Uji penurunan peran' }, admin),
        /Pengurus terakhir/
      );
      const other = await makeKomunitas(prisma, 12);
      const foreign = await member(other.id, 'ANGGOTA');
      await assert.rejects(service.changeMemberRole(k.id, foreign.m.id, { role: 'PETUGAS' }, pengurus.auth), NotFoundException);
    });
  });

  describe('permintaan bergabung', () => {
    it('DTO: tolak butuh alasan 1..300 (satu pesan); setuju tanpa alasan boleh', async () => {
      const msgs = [
        ...(await errors(ResolveJoinRequestDto, { status: 'REJECTED' })),
        ...(await errors(ResolveJoinRequestDto, { status: 'REJECTED', reason: '  ' })),
        ...(await errors(ResolveJoinRequestDto, { status: 'REJECTED', reason: 'x'.repeat(301) }))
      ];
      assert.equal(msgs.length, 3);
      assert.equal(new Set(msgs).size, 1);
      assert.equal((await errors(ResolveJoinRequestDto, { status: 'APPROVED' })).length, 0);
    });

    it('service: tolak tanpa alasan 400; proses ulang 409 "Permintaan ini sudah diproses."', async () => {
      const k = await makeKomunitas(prisma, 12);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
      const pengurus = await member(k.id, 'PENGURUS');
      const warga = await makeUser(prisma);
      const req = await service.requestJoin(k.id, warga.id);
      await assert.rejects(
        service.resolveJoinRequest(k.id, req.id, { status: 'REJECTED' }, pengurus.user.id),
        (e: unknown) => e instanceof BadRequestException && /Alasan penolakan wajib/.test((e as Error).message)
      );
      const done = await service.resolveJoinRequest(k.id, req.id, { status: 'REJECTED', reason: 'Di luar wilayah' }, pengurus.user.id);
      assert.equal(done.status, 'REJECTED');
      await assert.rejects(
        service.resolveJoinRequest(k.id, req.id, { status: 'APPROVED' }, pengurus.user.id),
        (e: unknown) => e instanceof ConflictException && (e as Error).message === 'Permintaan ini sudah diproses.'
      );
    });
  });
});
