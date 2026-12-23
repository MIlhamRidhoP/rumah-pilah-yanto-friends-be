import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, hashPassword } from '@green-community/database';
import type { GlobalRole, KomunitasRole, UserSummary, UserStatus as SharedUserStatus } from '@green-community/types';
import { AuthService } from '../auth/auth.service';
import { assertAdminRegionScope, assertRegionalAdminHasScope, getAdminScope, isSuperAdmin } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { emailInsensitive, findUserIdByEmail } from '../common/email';
import { activePengurusUserIds, adminReason, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import {
  EXPORT_MAX_ROWS,
  EXPORT_MIME,
  exportFilename,
  limitRows,
  renderExport,
  type ExportFormat,
  type ExportTable
} from '../common/export-file';
import { assertUserNotLastActiveStaff } from '../komunitas/staf-terakhir';
import { ulangBilaBentrokUnik } from '../common/retry-unik';
import { ilikeContains, ilikeEquals } from '../common/teks-like';

const ACCOUNT_RECOVERY_WINDOW_DAYS = 30;
const ACCOUNT_RECOVERY_WINDOW_MS = ACCOUNT_RECOVERY_WINDOW_DAYS * 24 * 60 * 60 * 1000;

function startOfMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

const USER_SUMMARY_INCLUDE = {
  globalRoles: true,
  memberships: { include: { komunitas: { select: { name: true } } } }
} satisfies Prisma.UserInclude;

type UserWithSummaryRelations = Prisma.UserGetPayload<{ include: typeof USER_SUMMARY_INCLUDE }>;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService
  ) {}

  /**
   * Pagar wilayah Admin Wilayah (keputusan pemilik butir 8). Aturan: REGIONAL_ADMIN dengan `regionScope` hanya melihat dan mengubah
   * pengguna yang punya keanggotaan (status apa pun) di komunitas berkecamatan sama (tanpa membedakan huruf besar/kecil). Pengguna tanpa
   * keanggotaan, atau hanya di luar wilayah, tidak terlihat (daftar/ekspor/statistik/by-email) dan aksinya ditolak 403.
   * Super Admin (peran maupun email) tanpa batas. REGIONAL_ADMIN tanpa regionScope: 403 (keputusan pemilik butir 2).
   * `actorId` opsional supaya pemanggil lama tanpa konteks pelaku tetap bekerja.
   */
  private async regionScopeOf(actorId?: string): Promise<string | null> {
    if (!actorId) return null;
    const scope = await getAdminScope(this.prisma, actorId);
    assertRegionalAdminHasScope(scope);
    return scope.regionScope;
  }

  private inRegionWhere(regionScope: string): Prisma.UserWhereInput {
    return { memberships: { some: { komunitas: { kecamatan: ilikeEquals(regionScope) } } } };
  }

  /** 403 bila pelaku Admin Wilayah dan pengguna target tidak punya keanggotaan di komunitas sewilayah. */
  async assertUserInActorRegion(targetId: string, actorId: string): Promise<void> {
    const regionScope = await this.regionScopeOf(actorId);
    if (!regionScope) return;
    const hit = await this.prisma.user.count({ where: { id: targetId, ...this.inRegionWhere(regionScope) } });
    if (hit === 0) throw new ForbiddenException(`Admin Wilayah hanya dapat mengelola pengguna di wilayah tugasnya (${regionScope})`);
  }

  /** Filter `komunitasId` (opsional): Admin Wilayah hanya boleh memakai komunitas sewilayah, selain itu 403. Komunitas tak ada = hasil kosong. */
  private async assertKomunitasFilterAllowed(komunitasId: string | undefined, actorId?: string): Promise<void> {
    if (!komunitasId || !actorId) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
    await assertAdminRegionScope(this.prisma, actorId, k?.kecamatan);
  }

  async list(query: ListUsersQueryDto, actorId?: string) {
    await this.assertKomunitasFilterAllowed(query.komunitasId, actorId);
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 20;
    const where = await this.scopedWhere(this.listWhere(query), actorId);

    const sortOrder = query.sortOrder ?? 'desc';
    const orderBy: Prisma.UserOrderByWithRelationInput = query.sortBy ? { [query.sortBy]: sortOrder } : { createdAt: 'desc' };

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy,
        include: USER_SUMMARY_INCLUDE
      }),
      this.prisma.user.count({ where })
    ]);

    const lastActive = await this.lastActiveByUser(items.map((u) => u.id));

    return {
      // Tambahan khusus daftar: wilayah tugas per peran global (null = Super Admin atau belum ada wilayah). Respons ringkasan lain tidak berubah.
      items: items.map((u) => ({
        ...this.toSummary(u, lastActive.get(u.id)),
        globalRoles: u.globalRoles.map((r) => ({ role: r.role as GlobalRole, regionScope: r.regionScope?.trim() || null })),
        regionScope: u.globalRoles[0]?.regionScope?.trim() || null
      })),
      total,
      page,
      pageSize
    };
  }

  /**
   * C14: ekspor CSV admin. Semua pengguna yang cocok dengan filter diambil bertahap per `batchSize` (tidak terpotong di 1.000 baris
   * seperti dulu), dan ekspor data pribadi (berisi email) dicatat di AuditLog.
   */
  async exportAll(
    query: Pick<ListUsersQueryDto, 'search' | 'status' | 'roleFilter' | 'komunitasId'>,
    actorId: string,
    batchSize = 500,
    /** Admin A2: format berkas bila ekspor csv|xlsx|pdf (dicatat di jejak); kosong = JSON lama. */
    format?: ExportFormat
  ) {
    await this.assertKomunitasFilterAllowed(query.komunitasId, actorId);
    const where = await this.scopedWhere(this.listWhere(query), actorId);
    const items: UserSummary[] = [];
    for (let skip = 0; ; skip += batchSize) {
      const batch = await this.prisma.user.findMany({
        where,
        skip,
        take: batchSize,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        include: USER_SUMMARY_INCLUDE
      });
      const lastActive = await this.lastActiveByUser(batch.map((u) => u.id));
      items.push(...batch.map((u) => this.toSummary(u, lastActive.get(u.id))));
      if (batch.length < batchSize) break;
    }
    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'USERS_EXPORTED',
        entityType: 'User',
        entityId: actorId,
        diff: {
          search: query.search ?? null,
          status: query.status ?? null,
          roleFilter: query.roleFilter ?? null,
          komunitasId: query.komunitasId ?? null,
          count: items.length,
          ...(format ? { format } : {})
        }
      }
    });
    return { items, total: items.length };
  }

  /** Admin A2 (butir 9): ekspor pengguna csv|xlsx|pdf, filter dan pagar wilayah sama dengan daftar; maksimal 10.000 baris (X-Export-Truncated). */
  async exportFile(
    query: Pick<ListUsersQueryDto, 'search' | 'status' | 'roleFilter' | 'komunitasId'>,
    actorId: string,
    format: ExportFormat
  ) {
    const { items } = await this.exportAll(query, actorId, 500, format);
    const { rows, truncated } = limitRows(items, EXPORT_MAX_ROWS);
    const day = new Date().toISOString().slice(0, 10);
    const subtitle = [`Dibuat ${day}`];
    if (truncated) subtitle.push(`Dibatasi ${EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`);
    const table: ExportTable = {
      title: 'Daftar Pengguna',
      subtitle,
      kpis: [{ label: 'Jumlah pengguna', value: String(rows.length) }],
      columns: [
        { key: 'nama', header: 'Nama', width: 24 },
        { key: 'email', header: 'Email', width: 30 },
        { key: 'telepon', header: 'Telepon', width: 16 },
        { key: 'status', header: 'Status', width: 12 },
        { key: 'adminRole', header: 'Peran admin', width: 16 },
        { key: 'keanggotaan', header: 'Keanggotaan', width: 48 },
        { key: 'dibuat', header: 'Dibuat', width: 14 }
      ],
      rows: rows.map((u) => ({
        nama: u.name,
        email: u.email,
        telepon: u.phone ?? '',
        status: u.status,
        adminRole: u.globalRole ?? '',
        keanggotaan: u.memberships.map((m) => `${m.komunitasName} (${m.role}${m.status === 'ACTIVE' ? '' : ', nonaktif'})`).join('; '),
        dibuat: u.createdAt.slice(0, 10)
      }))
    };
    const buffer = await renderExport(format, table);
    return {
      buffer,
      filename: exportFilename('daftar-pengguna', day, null, format),
      contentType: EXPORT_MIME[format],
      count: rows.length,
      truncated
    };
  }

  private async scopedWhere(where: Prisma.UserWhereInput, actorId?: string): Promise<Prisma.UserWhereInput> {
    const regionScope = await this.regionScopeOf(actorId);
    return regionScope ? { AND: [where, this.inRegionWhere(regionScope)] } : where;
  }

  private listWhere(query: Pick<ListUsersQueryDto, 'search' | 'status' | 'roleFilter' | 'komunitasId'>): Prisma.UserWhereInput {
    // roleFilter KOMUNITAS + komunitasId digabung dalam satu `some` supaya peran dicari di komunitas yang sama.
    const memberFilter: Prisma.KomunitasMembershipWhereInput | null =
      query.roleFilter && query.roleFilter !== 'ADMIN'
        ? { role: query.roleFilter, ...(query.komunitasId ? { komunitasId: query.komunitasId } : {}) }
        : query.komunitasId
          ? { komunitasId: query.komunitasId }
          : null;
    return {
      // Soft-deleted accounts are anonymised tombstones — never list them in the admin table.
      status: { not: 'DELETED' },
      ...(query.search ? { OR: [{ name: ilikeContains(query.search) }, { email: ilikeContains(query.search) }] } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.roleFilter === 'ADMIN' ? { globalRoles: { some: {} } } : {}),
      ...(memberFilter ? { memberships: { some: memberFilter } } : {})
    };
  }

  /** Waktu terakhir sesi masuk atau diperbarui per pengguna (sesi berputar saat token disegarkan). Tidak ada sesi = belum pernah masuk. */
  private async lastActiveByUser(ids: string[]): Promise<Map<string, Date>> {
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.userSession.groupBy({ by: ['userId'], where: { userId: { in: ids } }, _max: { lastUsedAt: true } });
    return new Map(rows.flatMap((r) => (r._max.lastUsedAt ? [[r.userId, r._max.lastUsedAt] as const] : [])));
  }

  private toSummary(u: UserWithSummaryRelations, lastActiveAt: Date | undefined): UserSummary {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone ?? null,
      status: u.status as SharedUserStatus,
      globalRole: (u.globalRoles[0]?.role as GlobalRole) ?? null,
      memberships: u.memberships.map((m) => ({
        membershipId: m.id,
        komunitasId: m.komunitasId,
        komunitasName: m.komunitas.name,
        role: m.role as KomunitasRole,
        memberCode: m.memberCode,
        // UD04: tabel Pengguna menampilkan keanggotaan ACTIVE dan menandai yang nonaktif.
        status: m.status
      })),
      lastActiveAt: lastActiveAt?.toISOString() ?? null,
      createdAt: u.createdAt.toISOString()
    };
  }

  async getSummary(id: string, actorId?: string): Promise<UserSummary> {
    if (actorId) await this.assertUserInActorRegion(id, actorId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id }, include: USER_SUMMARY_INCLUDE });
    return this.toSummary(user, (await this.lastActiveByUser([user.id])).get(user.id));
  }

  async stats(actorId?: string) {
    const monthStart = startOfMonth();
    const regionScope = await this.regionScopeOf(actorId);
    const scoped: Prisma.UserWhereInput = regionScope ? this.inRegionWhere(regionScope) : {};
    const [total, suspended, newThisMonth, inactive] = await Promise.all([
      this.prisma.user.count({ where: { ...scoped, status: { not: 'DELETED' } } }),
      this.prisma.user.count({ where: { ...scoped, status: 'SUSPENDED' } }),
      this.prisma.user.count({ where: { ...scoped, status: { not: 'DELETED' }, createdAt: { gte: monthStart } } }),
      this.prisma.user.count({ where: { ...scoped, status: 'INACTIVE' } })
    ]);
    return { total, suspended, newThisMonth, inactive };
  }

  /**
   * Admin suspend/aktifkan/nonaktifkan. Pembatas setara deleteUser/updateUser (C02): pelaku harus masih admin global, tidak bisa
   * menargetkan diri sendiri, akun admin hanya bisa diubah Super Admin, dan Super Admin aktif terakhir tidak bisa disuspend atau
   * dinonaktifkan. Akun DELETED adalah status akhir dan tidak bisa dihidupkan lagi (C17). Dicatat di AuditLog. Respons berupa
   * ringkasan (UserSummary), bukan baris User mentah (C01).
   */
  async updateStatus(
    id: string,
    status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED',
    actorId: string,
    /** Admin A2 (D2): alasan 5..300 dari controller; dicatat di audit (byAdmin) dan diberitahukan ke Pengurus komunitas akun itu. */
    reason?: string
  ): Promise<UserSummary> {
    await this.authService.assertStillGlobalAdmin(actorId);

    if (id === actorId) {
      throw new BadRequestException('Anda tidak dapat mengubah status akun Anda sendiri.');
    }

    const user = await this.prisma.user.findUnique({ where: { id }, include: { globalRoles: true } });
    if (!user || user.status === 'DELETED') throw new NotFoundException('Pengguna tidak ditemukan');
    await this.assertUserInActorRegion(id, actorId);

    if (user.globalRoles.length > 0 && !(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengubah status akun admin.');
    }

    // Don't orphan the platform: the last active SUPER_ADMIN can't be suspended/deactivated.
    if (status !== 'ACTIVE' && user.globalRoles.some((r) => r.role === 'SUPER_ADMIN')) {
      const otherActiveSuperAdmins = await this.prisma.globalRoleAssignment.count({
        where: { role: 'SUPER_ADMIN', userId: { not: id }, user: { status: 'ACTIVE' } }
      });
      if (otherActiveSuperAdmins === 0) {
        throw new BadRequestException('Tidak dapat menonaktifkan Super Admin aktif terakhir. Tambahkan Super Admin lain lebih dulu.');
      }
    }

    const affectedKomunitas = reason
      ? [
          ...new Set(
            (
              await this.prisma.komunitasMembership.findMany({ where: { userId: id, status: 'ACTIVE' }, select: { komunitasId: true } })
            ).map((m) => m.komunitasId)
          )
        ]
      : [];
    await this.prisma.$transaction(async (tx) => {
      // Admin A2 (butir 8): menonaktifkan/menangguhkan akun aktif tidak boleh meninggalkan komunitas tanpa Pengurus/pencatat aktif (kunci staf-terakhir).
      if (status !== 'ACTIVE' && user.status === 'ACTIVE') await assertUserNotLastActiveStaff(tx, id);
      await tx.user.update({ where: { id }, data: { status } });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_USER_STATUS_UPDATE',
          entityType: 'User',
          entityId: id,
          diff: { status: { from: user.status, to: status }, ...(reason ? { reason, byAdmin: true } : {}) }
        }
      });
    });
    if (reason) {
      const adminActor = { id: actorId, globalRole: 'REGIONAL_ADMIN' } as unknown as Parameters<typeof notifyPengurusAdminChange>[1];
      for (const kid of affectedKomunitas) {
        await notifyPengurusAdminChange(
          this.prisma,
          adminActor,
          kid,
          `status akun ${user.name} (${user.status} menjadi ${status})`,
          reason,
          {
            aksi: 'USER_STATUS',
            userId: id
          }
        );
      }
    }
    if (status !== 'ACTIVE') {
      // Suspended/deactivated: kill outstanding tokens so they can't keep calling the
      // API or refresh their way back in before the access token expires.
      await this.authService.invalidateSessions(id);
    }
    return this.getSummary(id);
  }

  /**
   * Admin edit of a user's core profile — name, login email, phone — for fixing a
   * mistyped account or keeping records current. Guardrails mirror deleteUser: the
   * actor must still be a global admin, and touching a fellow admin's account is
   * Super Admin-only. Email/phone stay globally unique; the change is written to the
   * audit log against the actor. Status and roles have their own dedicated endpoints.
   */
  async updateUser(targetId: string, actorId: string, dto: UpdateUserDto): Promise<UserSummary> {
    await this.authService.assertStillGlobalAdmin(actorId);

    const user = await this.prisma.user.findUnique({
      where: { id: targetId },
      include: { globalRoles: true }
    });
    if (!user || user.status === 'DELETED') {
      throw new NotFoundException('Pengguna tidak ditemukan');
    }
    await this.assertUserInActorRegion(targetId, actorId);

    // Editing a fellow admin's credentials is a Super Admin-only action — mirrors the
    // gate on deleteUser and assign/revokeGlobalRole.
    if (user.globalRoles.length > 0 && !(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengubah akun admin.');
    }

    const data: Prisma.UserUpdateInput = {};
    const diff: Record<string, { from: string | null; to: string | null }> = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('Nama tidak boleh kosong');
      if (name !== user.name) {
        data.name = name;
        diff.name = { from: user.name, to: name };
      }
    }

    if (dto.email !== undefined) {
      const email = dto.email.trim().toLowerCase();
      if (!email) throw new BadRequestException('Email tidak boleh kosong');
      if (email !== user.email) {
        // A06: bentrok dicek tanpa peduli huruf besar-kecil (akun lama bisa tersimpan berhuruf besar).
        const taken = await this.prisma.user.findFirst({
          where: { email: emailInsensitive(email), id: { not: targetId } },
          select: { id: true }
        });
        if (taken) throw new BadRequestException('Email sudah digunakan akun lain');
        data.email = email;
        diff.email = { from: user.email, to: email };
      }
    }

    if (dto.phone !== undefined) {
      // `phone` is unique — normalise a blank string to null so unset accounts don't collide.
      const phone = dto.phone?.trim() || null;
      if (phone !== user.phone) {
        if (phone) {
          const taken = await this.prisma.user.findFirst({ where: { phone, id: { not: targetId } }, select: { id: true } });
          if (taken) throw new BadRequestException('Nomor telepon sudah digunakan akun lain');
        }
        data.phone = phone;
        diff.phone = { from: user.phone, to: phone };
      }
    }

    if (Object.keys(diff).length === 0) {
      return this.getSummary(targetId);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: targetId }, data });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_USER_UPDATE',
          entityType: 'User',
          entityId: targetId,
          diff
        }
      });
    });

    return this.getSummary(targetId);
  }

  /**
   * Admin "hapus pengguna" — for a mistyped/duplicate account an admin wants to retire.
   * Soft delete, exactly like AuthService.deleteAccount: the row stays (setoran, poin,
   * audit log all FK to it), status flips to DELETED, PII is scrubbed, and the unique
   * email/phone are freed so the account can be re-created cleanly. Difference from the
   * self-service path: no password check — it's gated on the actor's admin role plus the
   * guardrails below, and it's recorded against the actor in the audit log.
   */
  async deleteUser(targetId: string, actorId: string, reason?: string): Promise<{ deleted: true }> {
    await this.authService.assertStillGlobalAdmin(actorId);

    if (targetId === actorId) {
      throw new BadRequestException('Anda tidak dapat menghapus akun Anda sendiri dari sini.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: targetId },
      include: { globalRoles: true, memberships: true }
    });
    if (!user || user.status === 'DELETED') {
      throw new NotFoundException('Pengguna tidak ditemukan');
    }
    await this.assertUserInActorRegion(targetId, actorId);

    // Deleting a fellow admin is a SUPER_ADMIN-only escalation — mirrors the SUPER_ADMIN
    // gate on assign/revokeGlobalRole. A REGIONAL_ADMIN can remove ordinary users only.
    if (user.globalRoles.length > 0 && !(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat menghapus akun admin.');
    }

    // Don't orphan the platform: the last SUPER_ADMIN can't be removed.
    if (user.globalRoles.some((r) => r.role === 'SUPER_ADMIN')) {
      const otherSuperAdmins = await this.prisma.globalRoleAssignment.count({
        where: { role: 'SUPER_ADMIN', userId: { not: targetId } }
      });
      if (otherSuperAdmins === 0) {
        throw new BadRequestException('Tidak dapat menghapus Super Admin terakhir. Tambahkan Super Admin lain lebih dulu.');
      }
    }

    // A komunitas must never be left without an active pengurus/petugas — mirrors the
    // guard in AuthService.deleteAccount and KomunitasService.updateMemberStatus.
    for (const membership of user.memberships) {
      if (membership.status !== 'ACTIVE') continue;
      if (membership.role !== 'PENGURUS' && membership.role !== 'PETUGAS') continue;
      const others = await this.prisma.komunitasMembership.count({
        where: { komunitasId: membership.komunitasId, role: membership.role, status: 'ACTIVE', id: { not: membership.id } }
      });
      if (others === 0) {
        const label = membership.role === 'PENGURUS' ? 'petugas' : 'pencatat komunitas';
        throw new BadRequestException(
          `Pengguna ini ${label} terakhir yang aktif di salah satu komunitas. Tunjuk penggantinya lebih dulu sebelum menghapus.`
        );
      }
    }

    const activeKomunitasIds = [...new Set(user.memberships.filter((m) => m.status === 'ACTIVE').map((m) => m.komunitasId))];
    // Admin A2 (D2): Pengurus dicatat SEBELUM keanggotaan akun ini dinonaktifkan; mereka diberi tahu beserta alasan.
    const pengurusByKomunitas = reason
      ? await Promise.all(
          activeKomunitasIds.map(async (kid) => ({
            kid,
            ids: (await activePengurusUserIds(this.prisma, kid)).filter((p) => p !== targetId)
          }))
        )
      : [];
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Detach from every komunitas so rosters and membership-derived stats stop counting
      // them, but keep the membership rows (deposit history FK's to them).
      await tx.komunitasMembership.updateMany({ where: { userId: targetId, status: 'ACTIVE' }, data: { status: 'INACTIVE' } });
      await tx.komunitasJoinRequest.deleteMany({ where: { userId: targetId, status: 'PENDING' } });
      // Strip any admin roles so the account can't be resurrected with console access.
      await tx.globalRoleAssignment.deleteMany({ where: { userId: targetId } });
      await tx.userSession.updateMany({ where: { userId: targetId, revokedAt: null }, data: { revokedAt: now } });

      // Keputusan tim No. 53: data pribadi ditahan 30 hari sebelum dianonimkan permanen agar Super Admin dapat memulihkan.
      await tx.user.update({
        where: { id: targetId },
        data: {
          status: 'DELETED',
          deletedAt: now,
          anonymizedAt: null,
          tokenVersion: { increment: 1 }
        }
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_USER_DELETE',
          entityType: 'User',
          entityId: targetId,
          // Terkait satu komunitas hanya bila akun itu aktif di tepat satu komunitas; selain itu lintas komunitas (null).
          komunitasId: activeKomunitasIds.length === 1 ? activeKomunitasIds[0] : null,
          diff: { name: user.name, email: user.email, reason: reason ?? null, ...(reason ? { byAdmin: true } : {}) }
        }
      });
    });

    if (reason) {
      const adminActor = { id: actorId, globalRole: 'REGIONAL_ADMIN' } as unknown as Parameters<typeof notifyPengurusAdminChange>[1];
      for (const { kid, ids } of pengurusByKomunitas) {
        await notifyPengurusAdminChange(
          this.prisma,
          adminActor,
          kid,
          `akun ${user.name} (dihapus)`,
          reason,
          { aksi: 'USER_DELETE', userId: targetId },
          ids
        );
      }
    }

    return { deleted: true };
  }

  /**
   * Keputusan tim No. 53: daftar akun DELETED yang masih dalam masa pemulihan 30 hari (belum dianonimkan).
   * Khusus Super Admin.
   */
  async listRecoverableDeleted(actorId: string) {
    await this.authService.assertStillGlobalAdmin(actorId);
    if (!(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat melihat daftar akun terhapus.');
    }
    const cutoff = new Date(Date.now() - ACCOUNT_RECOVERY_WINDOW_MS);
    const rows = await this.prisma.user.findMany({
      where: {
        status: 'DELETED',
        anonymizedAt: null,
        deletedAt: { gte: cutoff }
      },
      orderBy: { deletedAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        deletedAt: true,
        createdAt: true,
        // Peran terakhir: hanya peran, kode anggota, dan nama komunitas (tanpa data sensitif lain).
        globalRoles: { select: { role: true } },
        memberships: { orderBy: { joinedAt: 'desc' }, select: { role: true, memberCode: true, komunitas: { select: { name: true } } } }
      }
    });
    return {
      items: rows.map((u) => {
        const deletedAt = u.deletedAt ?? u.createdAt;
        const lastMembership = u.memberships[0] ?? null;
        const lastGlobal = u.globalRoles[0]?.role ?? null;
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          phone: u.phone ?? null,
          lastRole: lastGlobal ?? lastMembership?.role ?? null,
          lastKomunitasName: lastMembership?.komunitas.name ?? null,
          memberCode: lastMembership?.memberCode ?? null,
          deletedAt: deletedAt.toISOString(),
          recoverableUntil: new Date(deletedAt.getTime() + ACCOUNT_RECOVERY_WINDOW_MS).toISOString(),
          createdAt: u.createdAt.toISOString()
        };
      }),
      total: rows.length,
      recoveryWindowDays: ACCOUNT_RECOVERY_WINDOW_DAYS
    };
  }

  /**
   * Keputusan tim No. 53: pulihkan akun DELETED dalam masa 30 hari sebelum dianonimkan.
   * Khusus Super Admin; mutasi admin biasa (C17) tetap menolak akun DELETED.
   */
  async restoreUser(targetId: string, actorId: string): Promise<UserSummary> {
    await this.authService.assertStillGlobalAdmin(actorId);
    if (!(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat memulihkan akun terhapus.');
    }

    const user = await this.prisma.user.findUnique({ where: { id: targetId } });
    if (!user || user.status !== 'DELETED') {
      throw new NotFoundException('Akun terhapus tidak ditemukan');
    }
    if (user.anonymizedAt || !user.deletedAt) {
      throw new BadRequestException('Data akun ini sudah dianonimkan secara permanen dan tidak dapat dipulihkan.');
    }
    if (Date.now() - user.deletedAt.getTime() > ACCOUNT_RECOVERY_WINDOW_MS) {
      throw new BadRequestException('Masa pemulihan 30 hari sudah berakhir; akun ini tidak dapat dipulihkan.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetId },
        data: { status: 'ACTIVE', deletedAt: null }
      });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_USER_RESTORED',
          entityType: 'User',
          entityId: targetId,
          diff: { deletedAt: user.deletedAt!.toISOString() }
        }
      });
    });

    return this.getSummary(targetId);
  }

  /**
   * Keputusan tim No. 53: anonimkan permanen akun DELETED yang sudah melewati masa pemulihan 30 hari.
   * Setelah ini, email & nomor HP dibebaskan untuk pendaftaran ulang dan akun tidak dapat dipulihkan lagi.
   */
  async anonymizeExpiredDeletedUsers(now = new Date(), options?: { dryRun?: boolean }) {
    const cutoff = new Date(now.getTime() - ACCOUNT_RECOVERY_WINDOW_MS);
    const expired = await this.prisma.user.findMany({
      where: {
        status: 'DELETED',
        anonymizedAt: null,
        deletedAt: { lte: cutoff }
      },
      select: { id: true }
    });

    if (options?.dryRun) {
      return {
        dryRun: true as const,
        eligibleCount: expired.length,
        anonymizedCount: 0,
        userIds: expired.map((u) => u.id)
      };
    }

    for (const u of expired) {
      await this.prisma.user.update({
        where: { id: u.id },
        data: {
          name: 'Pengguna Terhapus',
          email: `deleted+${u.id}@deleted.invalid`,
          phone: null,
          phonePublic: false,
          avatarUrl: null,
          passwordHash: hashPassword(randomUUID()),
          emailVerifiedAt: null,
          totpSecret: null,
          totpEnabledAt: null,
          anonymizedAt: now
        }
      });
    }

    return {
      dryRun: false as const,
      eligibleCount: expired.length,
      anonymizedCount: expired.length,
      userIds: expired.map((u) => u.id)
    };
  }

  /**
   * Admin A2-D6: ubah status banyak akun sekaligus. Alasan wajib 5..300 (400 untuk seluruh permintaan). Akun admin, akun pelaku sendiri,
   * akun tidak ditemukan/terhapus, status yang sudah sama, di luar wilayah, dan penjaga staf terakhir menjadi `DILEWATI` beserta
   * alasannya; yang lain diproses lewat jalur tunggal `updateStatus` (audit + notifikasi + sesi dicabut).
   */
  async bulkUpdateStatus(userIds: string[], status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED', reasonInput: string | undefined, actorId: string) {
    await this.authService.assertStillGlobalAdmin(actorId);
    await this.regionScopeOf(actorId); // Admin Wilayah tanpa wilayah: 403 untuk seluruh permintaan
    const why = adminReason({ globalRole: 'REGIONAL_ADMIN' } as never, reasonInput) ?? '';
    const unique = [...new Set(userIds)];
    const users = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: unique } },
          select: { id: true, name: true, status: true, globalRoles: { select: { role: true } } }
        })
      ).map((u) => [u.id, u])
    );
    const hasil: { id: string; name: string | null; status: 'BERHASIL' | 'DILEWATI'; alasan: string | null }[] = [];
    const skip = (id: string, name: string | null, alasan: string) => hasil.push({ id, name, status: 'DILEWATI', alasan });
    for (const id of unique) {
      const u = users.get(id);
      if (id === actorId) skip(id, u?.name ?? null, 'Akun Anda sendiri dilewati');
      else if (!u || u.status === 'DELETED') skip(id, u?.name ?? null, 'Pengguna tidak ditemukan');
      else if (u.globalRoles.length > 0) skip(id, u.name, 'Akun admin dilewati');
      else if (u.status === status) skip(id, u.name, 'Status akun sudah sama');
      else {
        try {
          await this.updateStatus(id, status, actorId, why);
          hasil.push({ id, name: u.name, status: 'BERHASIL', alasan: null });
        } catch (err) {
          if (!(err instanceof BadRequestException || err instanceof ForbiddenException || err instanceof NotFoundException)) throw err;
          skip(id, u.name, err.message);
        }
      }
    }
    const berhasil = hasil.filter((h) => h.status === 'BERHASIL').length;
    return { total: hasil.length, berhasil, dilewati: hasil.length - berhasil, hasil };
  }

  /**
   * Admin sets a user's password directly — no email OTP round-trip, so it works without
   * SMTP (mirrors createAdmin). Every existing session drops immediately via the
   * tokenVersion bump, exactly like the self-service reset. Touching a fellow admin's
   * password is Super Admin-only, mirroring updateUser/deleteUser.
   */
  async resetPassword(targetId: string, actorId: string, password: string): Promise<{ reset: true }> {
    await this.authService.assertStillGlobalAdmin(actorId);

    const user = await this.prisma.user.findUnique({ where: { id: targetId }, include: { globalRoles: true } });
    if (!user || user.status === 'DELETED') throw new NotFoundException('Pengguna tidak ditemukan');
    await this.assertUserInActorRegion(targetId, actorId);

    if (user.globalRoles.length > 0 && !(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat menyetel ulang kata sandi admin.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetId },
        data: { passwordHash: hashPassword(password), mustChangePassword: targetId !== actorId }
      });
      await tx.auditLog.create({
        data: { actorId, action: 'ADMIN_USER_PASSWORD_RESET', entityType: 'User', entityId: targetId, diff: {} }
      });
    });

    // Force every existing session to re-auth with the new password.
    await this.authService.invalidateSessions(targetId);
    return { reset: true };
  }

  /**
   * Provisions a brand-new admin account with a password the Super Admin sets directly —
   * no email round-trip, so it works without SMTP and is usable immediately. New accounts
   * are always REGIONAL_ADMIN; SUPER_ADMIN is not mintable here by design. 2FA is opt-in
   * and can be enabled later by the new admin from Pengaturan.
   *
   * Super Admin-only: an Admin Wilayah can view the team but not add to it.
   */
  async createAdmin(dto: { name: string; email: string; password: string; regionScope?: string }, actorId: string) {
    await this.authService.assertStillGlobalAdmin(actorId);
    if (!(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat menambah admin baru');
    }

    const email = dto.email.trim().toLowerCase();
    const existing = await findUserIdByEmail(this.prisma, email);
    if (existing) throw new BadRequestException('Email sudah terdaftar');

    const regionScope = dto.regionScope?.trim();
    if (!regionScope) {
      throw new BadRequestException('Cakupan wilayah wajib diisi untuk Admin Wilayah');
    }

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          name: dto.name.trim(),
          email,
          passwordHash: hashPassword(dto.password),
          // Admin-provisioned: skip the OTP verification step, the account is trusted on creation.
          emailVerifiedAt: new Date(),
          status: 'ACTIVE'
        }
      });
      await tx.globalRoleAssignment.create({ data: { userId: created.id, role: 'REGIONAL_ADMIN', regionScope } });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_ACCOUNT_CREATED',
          entityType: 'User',
          entityId: created.id,
          diff: { name: created.name, email: created.email, role: 'REGIONAL_ADMIN', regionScope }
        }
      });
      return created;
    });

    return { id: user.id, name: user.name, email: user.email, globalRole: 'REGIONAL_ADMIN' as const, regionScope };
  }

  /**
   * Is this actor the platform Super Admin? True when they hold the SUPER_ADMIN role OR
   * they are the designated SUPER_ADMIN_EMAIL account (the seeded platform admin holds
   * only REGIONAL_ADMIN by role, so the email is what elevates them). Gates every
   * admin-team mutation below — an Admin Wilayah can read the team but not change it.
   */
  private async isSuperAdmin(userId: string): Promise<boolean> {
    return isSuperAdmin(this.prisma, userId);
  }

  async assignGlobalRole(userId: string, role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', actorId: string, regionScope?: string) {
    await this.authService.assertStillGlobalAdmin(actorId);
    // Managing the admin team is Super Admin-only. An Admin Wilayah can view the team
    // but cannot grant, promote or change roles.
    if (!(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengelola tim admin');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    // Akun DELETED adalah status akhir: tidak boleh diberi peran admin (C17).
    if (!user || user.status === 'DELETED') throw new NotFoundException('Pengguna tidak ditemukan');
    const normalizedScope = regionScope?.trim() || null;
    if (role === 'REGIONAL_ADMIN' && !normalizedScope) {
      throw new BadRequestException('Cakupan wilayah wajib diisi untuk Admin Wilayah');
    }
    // No token bump: a granted role is picked up on the target's next request, since
    // JwtStrategy re-reads roles from the DB. Bumping would needlessly log them out.
    // C03 / Keputusan tim No. 23: catat pemberian peran admin ke AuditLog.
    return ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const assignment = await tx.globalRoleAssignment.upsert({
          where: { userId_role: { userId, role } },
          create: { userId, role, regionScope: normalizedScope },
          update: { regionScope: normalizedScope }
        });
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'ADMIN_GLOBAL_ROLE_ASSIGNED',
            entityType: 'User',
            entityId: userId,
            diff: { role, regionScope: normalizedScope }
          }
        });
        return assignment;
      })
    );
  }

  async revokeGlobalRole(userId: string, role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', actorId: string) {
    await this.authService.assertStillGlobalAdmin(actorId);
    // Managing the admin team is Super Admin-only — an Admin Wilayah cannot revoke
    // another admin's access.
    if (!(await this.isSuperAdmin(actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengelola tim admin');
    }
    // Admin A5: tidak boleh mencabut peran global diri sendiri (mencegah mengunci diri dan platform tanpa admin).
    if (userId === actorId) {
      throw new BadRequestException('Anda tidak dapat mencabut peran admin Anda sendiri. Minta Super Admin lain melakukannya.');
    }
    // C03 / Keputusan tim No. 23: catat pencabutan peran admin ke AuditLog.
    await this.prisma.$transaction(async (tx) => {
      await tx.globalRoleAssignment.deleteMany({ where: { userId, role } });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ADMIN_GLOBAL_ROLE_REVOKED',
          entityType: 'User',
          entityId: userId,
          diff: { role }
        }
      });
    });
    // Tidak memaksa keluar: JwtStrategy membaca ulang peran global di setiap request, jadi rute admin langsung ditolak; FE memindahkan
    // pengguna ke aplikasi biasa dengan pesan.
    return { success: true };
  }

  /** Ringkasan allowlist (C01): tidak pernah mengirim passwordHash, totpSecret, tokenVersion, atau kolom MFA. */
  async findByEmail(email: string, actorId?: string): Promise<UserSummary | null> {
    // A06: tidak peka huruf besar-kecil.
    const userId = await findUserIdByEmail(this.prisma, email);
    const regionScope = await this.regionScopeOf(actorId);
    // Admin Wilayah: pengguna di luar wilayah dianggap tidak ada (null -> 404), sama seperti di daftar.
    const user = userId
      ? await this.prisma.user.findFirst({
          where: { id: userId, ...(regionScope ? this.inRegionWhere(regionScope) : {}) },
          include: USER_SUMMARY_INCLUDE
        })
      : null;
    return user ? this.toSummary(user, (await this.lastActiveByUser([user.id])).get(user.id)) : null;
  }
}
