import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, RewardCategory, RewardFulfillmentMethod } from '@green-community/database';
import type {
  AuthUser,
  ManagedRewardRedemption,
  PaginatedData,
  RedemptionStatus,
  RewardCategory as SharedRewardCategory,
  RewardFulfillmentMethod as SharedRewardFulfillmentMethod,
  RewardRedemptionResult,
  RewardRedemptionSummary
} from '@green-community/types';
import { randomInt } from 'crypto';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { assertKomunitasAdaUntukJejak, assertNotAdminWilayah, komunitasInRegion } from '../common/admin-wilayah';
import { ADMIN_WILAYAH_TANPA_WILAYAH_MESSAGE, adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { adminReason, isAdminActor, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import {
  EXPORT_MAX_ROWS,
  EXPORT_MIME,
  exportFilename,
  limitRows,
  renderExport,
  type ExportFileResult,
  type ExportFormat
} from '../common/export-file';
import { BulkRewardActiveDto } from './dto/bulk-reward-active.dto';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CancelRedemptionDto } from './dto/cancel-redemption.dto';
import { CreateRewardDto } from './dto/create-reward.dto';
import { FulfillRedemptionDto } from './dto/fulfill-redemption.dto';
import { QueryManageRedemptionsDto } from './dto/query-manage-redemptions.dto';
import { UpdateRewardDto } from './dto/update-reward.dto';

const REDEMPTION_INCLUDE = {
  reward: {
    select: {
      id: true,
      name: true,
      category: true,
      fulfillmentMethod: true,
      fulfillmentInfo: true,
      provider: true,
      imageUrl: true
    }
  },
  membership: {
    select: {
      id: true,
      userId: true,
      komunitasId: true,
      user: { select: { id: true, name: true } },
      komunitas: { select: { id: true, name: true } }
    }
  }
} satisfies Prisma.RewardRedemptionInclude;

type RedemptionRow = Prisma.RewardRedemptionGetPayload<{ include: typeof REDEMPTION_INCLUDE }>;

/** Tambahan ADITIF di atas tipe bersama: kode penukaran dan gambar hadiah (FE lama mengabaikannya). */
export type RedemptionSummaryWithCode = RewardRedemptionSummary & {
  code: string | null;
  reward: RewardRedemptionSummary['reward'] & { imageUrl: string | null };
};
/** Admin A4: nama pemroses (aditif; null bila belum diproses atau pengguna sudah tidak ada). */
export type ManagedRedemptionWithCode = ManagedRewardRedemption &
  RedemptionSummaryWithCode & { fulfilledByName: string | null; cancelledByName: string | null };
export type RewardRedemptionResultWithCode = RewardRedemptionResult & { code: string };

// Tanpa huruf/angka yang mudah tertukar (0/O, 1/I/L), supaya kode mudah dibacakan.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const CODE_ATTEMPTS = 5;

/** Kode penukaran unik per penukaran, mis. `TKR-7K2M9Q` (acak kriptografis; keunikan dijaga indeks unik DB). */
export function generateRedemptionCode(): string {
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `TKR-${out}`;
}

function isCodeCollision(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error) || (error as { code?: string }).code !== 'P2002') return false;
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) ? target.includes('code') : String(target ?? '').includes('code');
}

@Injectable()
export class RewardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pointsWalletService: PointsWalletService,
    private readonly notifications: NotificationsService
  ) {}

  /**
   * Filter lingkup katalog. Tanpa `user` (pemanggil internal lama): tanpa filter.
   * Anggota/staf: hadiah global + hadiah komunitas tempat ia anggota aktif (atau `komunitasId` bila diberikan dan ia anggotanya, selain itu 403).
   * Admin global: semua; Admin Wilayah: global + komunitas sewilayah (komunitasId luar wilayah 403; tanpa wilayah 403).
   */
  private async catalogScopeWhere(user: AuthUser | undefined, komunitasId?: string): Promise<Prisma.RewardCatalogItemWhereInput> {
    if (!user) return {};
    if (user.globalRole) {
      const region = await adminRegionScopeFilter(this.prisma, user);
      if (komunitasId) {
        await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);
        return { OR: [{ komunitasId: null }, { komunitasId }] };
      }
      return region ? { OR: [{ komunitasId: null }, { komunitas: komunitasInRegion(region) }] } : {};
    }
    const mine = [...new Set(user.memberships.map((m) => m.komunitasId))];
    if (komunitasId) {
      if (!mine.includes(komunitasId)) throw new ForbiddenException('Anda bukan anggota komunitas ini');
      return { OR: [{ komunitasId: null }, { komunitasId }] };
    }
    return { OR: [{ komunitasId: null }, { komunitasId: { in: mine } }] };
  }

  /** Pembuat hadiah yang memegang peran global (Admin). Pembuat NULL (hadiah lama) bukan Admin. */
  private async adminCreatorIds(createdByIds: (string | null)[]): Promise<Set<string>> {
    const ids = [...new Set(createdByIds.filter((x): x is string => !!x))];
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.globalRoleAssignment.findMany({ where: { userId: { in: ids } }, select: { userId: true } });
    return new Set(rows.map((r) => r.userId));
  }

  /**
   * Pengurus tahap 6: siapa yang membuat hadiah. Global selalu ADMIN; hadiah komunitas ADMIN bila pembuatnya memegang peran global,
   * PENGURUS bila pembuat lain, null bila pembuat tidak tercatat (hadiah lama).
   */
  private dibuatOleh(row: { komunitasId: string | null; createdById: string | null }, admins: Set<string>): 'ADMIN' | 'PENGURUS' | null {
    if (!row.komunitasId) return 'ADMIN';
    if (!row.createdById) return null;
    return admins.has(row.createdById) ? 'ADMIN' : 'PENGURUS';
  }

  private toCatalogItem<
    T extends {
      komunitasId: string | null;
      createdById: string | null;
      komunitas?: { name: string } | null;
      _count?: { redemptions: number };
    }
  >(row: T, admins: Set<string>) {
    const { komunitas, _count, ...rest } = row;
    return {
      ...rest,
      // Admin A4: jumlah penukaran (semua status) untuk kolom/ikon "sudah ditukar" di tabel Admin.
      redemptionCount: _count?.redemptions ?? 0,
      scope: row.komunitasId ? ('KOMUNITAS' as const) : ('GLOBAL' as const),
      komunitasName: komunitas?.name ?? null,
      dibuatOleh: this.dibuatOleh(row, admins)
    };
  }

  async findMany(category?: RewardCategory, includeUnavailable = false, user?: AuthUser, komunitasId?: string) {
    // B8: semua kategori (termasuk DONASI, PULSA, LAINNYA) boleh tampil ke warga bila hadiahnya aktif.
    const scope = await this.catalogScopeWhere(user, komunitasId);
    const rows = await this.prisma.rewardCatalogItem.findMany({
      where: {
        AND: [
          scope,
          ...(category ? [{ category }] : []),
          ...(includeUnavailable
            ? []
            : [
                { isActive: true },
                { OR: [{ stock: null }, { stock: { gt: 0 } }] },
                { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }
              ])
        ]
      },
      include: { komunitas: { select: { name: true } }, _count: { select: { redemptions: true } } },
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }]
    });
    const admins = await this.adminCreatorIds(rows.map((r) => r.createdById));
    return rows.map((r) => this.toCatalogItem(r, admins));
  }

  /** Detail satu hadiah, hanya bila terlihat oleh pemanggil (global, atau komunitas tempat ia anggota / wilayah Admin). */
  async findVisible(id: string, user: AuthUser) {
    const scope = await this.catalogScopeWhere(user);
    const row = await this.prisma.rewardCatalogItem.findFirst({
      where: { AND: [{ id }, scope] },
      include: { komunitas: { select: { name: true } }, _count: { select: { redemptions: true } } }
    });
    if (!row) throw new NotFoundException('Hadiah tidak ditemukan');
    return this.toCatalogItem(row, await this.adminCreatorIds([row.createdById]));
  }

  /** C10: setiap perubahan katalog hadiah dicatat di AuditLog (siapa, apa). */
  private audit(actorId: string, action: string, entityId: string, diff: object, komunitasId: string | null = null) {
    return this.prisma.auditLog.create({
      data: { actorId, action, entityType: 'RewardCatalogItem', entityId, komunitasId, diff: diff as never }
    });
  }

  /** Butir 8: hadiah global tidak punya komunitasId, jadi baca-saja untuk Admin Wilayah (403); Super Admin lolos. */
  private assertCatalogWritable(actorId: string) {
    return assertNotAdminWilayah(this.prisma, actorId, 'Hadiah global hanya dapat diubah Super Admin; Admin Wilayah hanya dapat melihat');
  }

  /**
   * Siapa boleh mengelola hadiah menurut lingkupnya (keputusan pemilik 12 Des No. 1 dan 3).
   * Global (komunitasId null): hanya Admin (Super Admin; Admin Wilayah 403); Pengurus hanya melihat.
   * Per komunitas: Pengurus komunitas itu HANYA untuk hadiah buatan Pengurus (atau hadiah lama tanpa pembuat); hadiah buatan Admin
   * hanya dilihat Pengurus. Admin yang berwenang atas wilayah komunitas itu boleh mengelola semuanya.
   * Tanpa `user` (pemanggil lama: rute dijaga RolesGuard): diperlakukan sebagai admin global.
   */
  private async assertCanManage(komunitasId: string | null, actorId: string, user?: AuthUser, existing?: { createdById: string | null }) {
    if (komunitasId === null) {
      if (user && !user.globalRole)
        throw new ForbiddenException('Hadiah global hanya dapat dikelola Admin; Pengurus hanya dapat melihatnya');
      await this.assertCatalogWritable(actorId);
      return;
    }
    if (user && !user.globalRole) {
      const isPengurus = user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
      if (!isPengurus) throw new ForbiddenException('Hanya Pengurus komunitas ini atau Admin yang dapat mengelola hadiah komunitas');
      if (existing?.createdById && (await this.adminCreatorIds([existing.createdById])).has(existing.createdById)) {
        throw new ForbiddenException('Hadiah ini dibuat Admin. Pengurus hanya dapat melihatnya; perubahan dilakukan Admin');
      }
      return;
    }
    await assertAdminRegionForKomunitas(this.prisma, { id: actorId, globalRole: true }, komunitasId);
  }

  /** Hadiah buatan Pengurus hanya boleh diserahkan "Diambil di komunitas" (digital dan mitra tetap Admin). */
  private assertPengurusFulfillment(user: AuthUser | undefined, method: RewardFulfillmentMethod | undefined) {
    if (user && !user.globalRole && method !== undefined && method !== RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS) {
      throw new BadRequestException('Hadiah komunitas buatan Pengurus hanya dapat diserahkan dengan cara Diambil di komunitas');
    }
  }

  /**
   * Admin A4-D1: Admin yang mengubah/menghapus hadiah KOMUNITAS buatan Pengurus (atau tanpa pembuat) wajib beralasan 5..300 dan
   * Pengurus komunitas itu diberi notifikasi. Hadiah global dan hadiah buatan Admin: alasan opsional, tanpa notifikasi.
   */
  private async adminGate(
    user: AuthUser | undefined,
    reward: { komunitasId: string | null; createdById: string | null },
    rawReason: string | null | undefined
  ): Promise<{ admin: boolean; notify: boolean; reason: string | null }> {
    if (!user || !isAdminActor(user)) return { admin: false, notify: false, reason: null };
    const byPengurus = !!reward.komunitasId && this.dibuatOleh(reward, await this.adminCreatorIds([reward.createdById])) !== 'ADMIN';
    if (byPengurus) return { admin: true, notify: true, reason: adminReason(user, rawReason) };
    const v = (rawReason ?? '').trim();
    return { admin: true, notify: false, reason: v ? v.slice(0, 300) : null };
  }

  async create(dto: CreateRewardDto, actorId: string, user?: AuthUser) {
    const komunitasId = dto.komunitasId ?? null;
    if (komunitasId) {
      const exists = await this.prisma.komunitas.findFirst({ where: { id: komunitasId, deletedAt: null }, select: { id: true } });
      if (!exists) throw new NotFoundException('Komunitas tidak ditemukan');
    }
    await this.assertCanManage(komunitasId, actorId, user);
    this.assertPengurusFulfillment(user, dto.fulfillmentMethod);
    if (dto.expiresAt && new Date(dto.expiresAt).getTime() < Date.now()) {
      throw new BadRequestException('Tanggal berlaku tidak boleh di masa lampau');
    }
    const created = await this.prisma.rewardCatalogItem.create({
      data: {
        name: dto.name,
        category: dto.category,
        fulfillmentMethod: dto.fulfillmentMethod ?? RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS,
        fulfillmentInfo: dto.fulfillmentInfo?.trim() || null,
        costPoints: dto.costPoints,
        stock: dto.stock ?? null,
        // Stok awal = stok saat dibuat (hanya bila terbatas).
        initialStock: dto.stock ?? null,
        imageUrl: dto.imageUrl,
        provider: dto.provider?.trim() || null,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        isFeatured: dto.isFeatured ?? false,
        komunitasId,
        createdById: actorId
      }
    });
    await this.audit(actorId, 'REWARD_CREATED', created.id, { ...dto }, komunitasId);
    return { ...created, dibuatOleh: this.dibuatOleh(created, await this.adminCreatorIds([created.createdById])) };
  }

  async findOne(id: string) {
    const reward = await this.prisma.rewardCatalogItem.findUnique({ where: { id } });
    if (!reward) throw new NotFoundException('Hadiah tidak ditemukan');
    return reward;
  }

  async update(id: string, dto: UpdateRewardDto, actorId: string, user?: AuthUser) {
    const before = await this.findOne(id);
    await this.assertCanManage(before.komunitasId, actorId, user, before);
    const gate = await this.adminGate(user, before, dto.reason);
    this.assertPengurusFulfillment(user, dto.fulfillmentMethod);
    if (dto.expiresAt && new Date(dto.expiresAt).getTime() < Date.now()) {
      throw new BadRequestException('Tanggal berlaku tidak boleh di masa lampau');
    }
    // C10: stok tidak ditimpa mutlak di atas penukaran bersamaan. Dengan `stockBefore` (stok saat form dibuka): stok yang tidak diubah
    // admin tidak ditulis; stok yang diubah hanya ditulis bila stok sekarang masih sama dengan `stockBefore`, selain itu 409.
    const { stockBefore, ...fields } = dto;
    delete fields.reason; // alasan tidak disimpan di baris hadiah; dicatat di audit
    const stockTouched = fields.stock !== undefined && !(stockBefore !== undefined && fields.stock === stockBefore);
    if (!stockTouched) delete fields.stock;
    // initialStock: stok naik = bertambah sebesar kenaikan; turun tidak mengubah, kecuali stok baru melebihi initialStock (set = stok baru).
    let initialStock: number | null | undefined;
    if (fields.stock !== undefined) {
      if (fields.stock === null) initialStock = null;
      else if (before.stock === null) initialStock = fields.stock;
      else {
        let base = before.initialStock ?? before.stock;
        if (fields.stock > before.stock) base += fields.stock - before.stock;
        initialStock = Math.max(base, fields.stock);
      }
    }
    const { count } = await this.prisma.rewardCatalogItem.updateMany({
      where: { id, ...(stockTouched && stockBefore !== undefined ? { stock: stockBefore } : {}) },
      data: {
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        ...(fields.category !== undefined ? { category: fields.category } : {}),
        ...(fields.fulfillmentMethod !== undefined ? { fulfillmentMethod: fields.fulfillmentMethod } : {}),
        ...(fields.fulfillmentInfo !== undefined ? { fulfillmentInfo: fields.fulfillmentInfo?.trim() || null } : {}),
        ...(fields.costPoints !== undefined ? { costPoints: fields.costPoints } : {}),
        ...(fields.stock !== undefined ? { stock: fields.stock, initialStock } : {}),
        ...(fields.imageUrl !== undefined ? { imageUrl: fields.imageUrl } : {}),
        ...(fields.provider !== undefined ? { provider: fields.provider?.trim() || null } : {}),
        ...(fields.expiresAt !== undefined ? { expiresAt: fields.expiresAt ? new Date(fields.expiresAt) : null } : {}),
        ...(fields.isFeatured !== undefined ? { isFeatured: fields.isFeatured } : {}),
        ...(fields.isActive !== undefined ? { isActive: fields.isActive } : {})
      }
    });
    if (count !== 1) {
      const current = await this.findOne(id);
      throw new ConflictException(
        `Stok hadiah berubah sejak form dibuka (sekarang ${current.stock ?? 'tanpa batas'}), mungkin karena ada penukaran. Muat ulang lalu simpan lagi.`
      );
    }
    await this.audit(
      actorId,
      'REWARD_UPDATED',
      id,
      {
        before: {
          stock: before.stock,
          costPoints: before.costPoints,
          isActive: before.isActive,
          fulfillmentMethod: before.fulfillmentMethod
        },
        changes: fields,
        ...(gate.reason ? { reason: gate.reason } : {}),
        ...(gate.admin ? { byAdmin: true } : {})
      },
      before.komunitasId
    );
    // Nonaktif dicatat tersendiri supaya mudah ditelusuri di jejak audit.
    if (fields.isActive === false && before.isActive) {
      await this.audit(
        actorId,
        'REWARD_DEACTIVATED',
        id,
        { name: before.name, ...(gate.reason ? { reason: gate.reason } : {}), ...(gate.admin ? { byAdmin: true } : {}) },
        before.komunitasId
      );
    }
    if (gate.notify && user && before.komunitasId) {
      const deactivated = fields.isActive === false && before.isActive;
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        before.komunitasId,
        deactivated ? `hadiah ${before.name} (dinonaktifkan)` : `hadiah ${before.name}`,
        gate.reason ?? '',
        { action: deactivated ? 'REWARD_DEACTIVATED' : 'REWARD_UPDATED', rewardId: id }
      );
    }
    const after = await this.findOne(id);
    return { ...after, dibuatOleh: this.dibuatOleh(after, await this.adminCreatorIds([after.createdById])) };
  }

  /** Hard-delete a reward. Refused once it has redemptions — those must keep referencing it,
   * so an already-used reward should be deactivated (isActive: false) instead. */
  async remove(id: string, actorId: string, user?: AuthUser, rawReason?: string | null) {
    const reward = await this.findOne(id);
    await this.assertCanManage(reward.komunitasId, actorId, user, reward);
    const gate = await this.adminGate(user, reward, rawReason);
    const redemptions = await this.prisma.rewardRedemption.count({ where: { rewardId: id } });
    if (redemptions > 0) {
      throw new BadRequestException('Hadiah ini sudah pernah ditukar, jadi tidak bisa dihapus. Nonaktifkan saja.');
    }
    await this.prisma.rewardCatalogItem.delete({ where: { id } });
    await this.audit(
      actorId,
      'REWARD_DELETED',
      id,
      {
        name: reward.name,
        category: reward.category,
        costPoints: reward.costPoints,
        ...(gate.reason ? { reason: gate.reason } : {}),
        ...(gate.admin ? { byAdmin: true } : {})
      },
      reward.komunitasId
    );
    if (gate.notify && user && reward.komunitasId) {
      await notifyPengurusAdminChange(this.prisma, user, reward.komunitasId, `hadiah ${reward.name} (dihapus)`, gate.reason ?? '', {
        action: 'REWARD_DELETED',
        rewardId: id
      });
    }
    return { removed: true };
  }

  /**
   * Admin A4-D5: aktif/nonaktif banyak hadiah sekaligus (maks. 100). Alasan wajib 5..300 untuk Admin. Tiap hadiah lewat `update`,
   * jadi pagar wilayah, hadiah global (Admin Wilayah baca saja), audit, dan notifikasi Pengurus sama seperti aksi tunggal.
   */
  async bulkActive(dto: BulkRewardActiveDto, user: AuthUser) {
    const reason = adminReason(user, dto.reason);
    if (!isAdminActor(user)) throw new ForbiddenException('Hanya Admin yang dapat mengubah banyak hadiah sekaligus');
    const ids = [...new Set(dto.ids)];
    const rows = new Map(
      (await this.prisma.rewardCatalogItem.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isActive: true } })).map(
        (r) => [r.id, r]
      )
    );
    const hasil: { id: string; name: string | null; status: 'BERHASIL' | 'DILEWATI'; alasan: string | null }[] = [];
    for (const id of ids) {
      const r = rows.get(id);
      const skip = (alasan: string) => hasil.push({ id, name: r?.name ?? null, status: 'DILEWATI', alasan });
      if (!r) skip('Hadiah tidak ditemukan');
      else if (r.isActive === dto.isActive) skip(dto.isActive ? 'Hadiah sudah aktif' : 'Hadiah sudah nonaktif');
      else {
        try {
          await this.update(id, { isActive: dto.isActive, reason: reason ?? undefined }, user.id, user);
          hasil.push({ id, name: r.name, status: 'BERHASIL', alasan: null });
        } catch (err) {
          if (!(
            err instanceof BadRequestException ||
            err instanceof ForbiddenException ||
            err instanceof NotFoundException ||
            err instanceof ConflictException
          ))
            throw err;
          skip(err.message);
        }
      }
    }
    const berhasil = hasil.filter((h) => h.status === 'BERHASIL').length;
    return { total: hasil.length, berhasil, dilewati: hasil.length - berhasil, hasil };
  }

  /** Admin A4-D7: ekspor riwayat penukaran (csv|xlsx|pdf), lingkup dan pagar wilayah sama dengan `redemptions/manage`; maks. 10.000 baris. */
  async exportRedemptions(query: QueryManageRedemptionsDto, user: AuthUser, format: ExportFormat): Promise<ExportFileResult> {
    const rows: ManagedRedemptionWithCode[] = [];
    const size = 100;
    for (let page = 1; rows.length <= EXPORT_MAX_ROWS; page += 1) {
      const res = await this.findManagedRedemptions({ ...query, page, pageSize: size }, user);
      rows.push(...res.items);
      if (rows.length >= res.total || res.items.length === 0) break;
    }
    const { rows: limited, truncated } = limitRows(rows, EXPORT_MAX_ROWS);
    const day = new Date().toISOString().slice(0, 10);
    const subtitle = [`Dibuat ${day}`];
    if (truncated) subtitle.push(`Dibatasi ${EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`);
    const buffer = await renderExport(format, {
      title: 'Riwayat Penukaran Hadiah',
      subtitle,
      kpis: [{ label: 'Jumlah penukaran', value: String(limited.length) }],
      columns: [
        { key: 'tanggal', header: 'Tanggal tukar', width: 20 },
        { key: 'kode', header: 'Kode', width: 14 },
        { key: 'anggota', header: 'Anggota', width: 24 },
        { key: 'komunitas', header: 'Komunitas', width: 24 },
        { key: 'hadiah', header: 'Hadiah', width: 28 },
        { key: 'cara', header: 'Cara penyerahan', width: 18 },
        { key: 'poin', header: 'Poin', type: 'int', width: 10 },
        { key: 'status', header: 'Status', width: 12 },
        { key: 'selesai', header: 'Tanggal selesai/batal', width: 20 },
        { key: 'oleh', header: 'Diproses oleh', width: 22 },
        { key: 'alasan', header: 'Alasan batal', width: 30 }
      ],
      rows: limited.map((r) => ({
        tanggal: r.redeemedAt.slice(0, 10),
        kode: r.code ?? '',
        anggota: r.anggotaName,
        komunitas: r.komunitasName,
        hadiah: r.reward.name,
        cara: r.fulfillmentMethod,
        poin: r.pointsSpent,
        status: r.status,
        selesai: (r.fulfilledAt ?? r.cancelledAt ?? '').slice(0, 10),
        oleh: r.fulfilledByName ?? r.cancelledByName ?? '',
        alasan: r.cancelReason ?? ''
      }))
    });
    await assertKomunitasAdaUntukJejak(this.prisma, query.komunitasId);
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: 'REWARD_REDEMPTIONS_EXPORTED',
        entityType: 'RewardRedemption',
        entityId: query.komunitasId ?? 'ALL',
        komunitasId: query.komunitasId ?? null,
        diff: { format, count: limited.length, truncated } as never
      }
    });
    return {
      buffer,
      filename: exportFilename('riwayat-penukaran-hadiah', day, null, format),
      contentType: EXPORT_MIME[format],
      count: limited.length,
      truncated
    };
  }

  /**
   * Penukaran dengan kunci yang sama sudah tercatat (jawaban pertama tidak sampai ke HP): kembalikan yang ada tanpa memotong poin atau stok lagi.
   * Penukaran yang sudah dibatalkan dijawab 409 supaya klien membuat kunci baru.
   */
  private async replayRedemption(
    rewardId: string,
    membershipId: string,
    clientRequestId?: string
  ): Promise<RewardRedemptionResultWithCode | null> {
    if (!clientRequestId) return null;
    const existing = await this.prisma.rewardRedemption.findUnique({
      where: { membershipId_clientRequestId: { membershipId, clientRequestId } },
      include: { reward: { select: { name: true } } }
    });
    if (!existing) return null;
    if (existing.rewardId !== rewardId)
      throw new ConflictException('Kunci permintaan ini sudah dipakai untuk hadiah lain. Coba tukar lagi.');
    if (existing.status === 'CANCELLED')
      throw new ConflictException('Penukaran ini sudah dibatalkan. Tukar lagi bila masih menginginkannya.');
    const { balance } = await this.pointsWalletService.getBalance(membershipId);
    return {
      redemptionId: existing.id,
      rewardName: existing.reward.name,
      pointsSpent: existing.pointsSpent,
      balanceAfter: balance,
      status: existing.status as RedemptionStatus,
      code: existing.code as string
    };
  }

  async redeem(rewardId: string, membershipId: string, user: AuthUser, clientRequestId?: string): Promise<RewardRedemptionResultWithCode> {
    await this.assertOwnership(user, membershipId);

    const replay = await this.replayRedemption(rewardId, membershipId, clientRequestId);
    if (replay) return replay;

    // Keputusan tim No. 9: komunitas dengan mode Rupiah saja tidak memakai fitur penukaran poin.
    const memberInfo = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      select: {
        userId: true,
        komunitasId: true,
        user: { select: { name: true } },
        komunitas: { select: { name: true, rewardDisplay: true } }
      }
    });
    if (!memberInfo) throw new NotFoundException('Keanggotaan tidak ditemukan');
    if (memberInfo.komunitas.rewardDisplay === 'RUPIAH') {
      throw new BadRequestException('Komunitas ini menggunakan mode Rupiah saja sehingga penukaran poin tidak aktif');
    }

    // B01 + Keputusan tim No. 12 (B3): stok, baris penukaran (selalu PENDING), dan pemotongan poin dalam SATU transaksi.
    const run = () =>
      this.prisma.$transaction(async (tx) => {
        const reward = await tx.rewardCatalogItem.findUnique({ where: { id: rewardId } });
        if (!reward) throw new NotFoundException('Hadiah tidak ditemukan');
        // Lingkup: hadiah komunitas hanya untuk anggota komunitas itu (hadiah global untuk semua).
        if (reward.komunitasId && reward.komunitasId !== memberInfo.komunitasId) {
          throw new ForbiddenException('Hadiah ini hanya untuk anggota komunitas lain');
        }
        if (!reward.isActive) throw new BadRequestException('Hadiah sedang tidak aktif');
        if (reward.stock !== null && reward.stock <= 0) throw new BadRequestException('Stok hadiah habis');
        if (reward.expiresAt && reward.expiresAt < new Date()) throw new BadRequestException('Hadiah sudah kedaluwarsa');

        if (reward.stock !== null) {
          const { count } = await tx.rewardCatalogItem.updateMany({
            where: { id: rewardId, stock: { gt: 0 } },
            data: { stock: { decrement: 1 } }
          });
          if (count !== 1) throw new BadRequestException('Stok hadiah habis');
        }

        const redemption = await tx.rewardRedemption.create({
          data: {
            membershipId,
            rewardId,
            pointsSpent: reward.costPoints,
            status: 'PENDING',
            fulfilledAt: null,
            code: generateRedemptionCode(),
            clientRequestId: clientRequestId ?? null
          }
        });

        const { balanceAfter } = await this.pointsWalletService.deductPoints(
          membershipId,
          reward.costPoints,
          `Tukar poin: ${reward.name}`,
          redemption.id,
          tx
        );
        return { reward, redemption, balanceAfter };
      });
    // Tabrakan kode (sangat jarang): seluruh transaksi sudah dibatalkan, jadi aman diulang dengan kode baru.
    let result: Awaited<ReturnType<typeof run>> | undefined;
    for (let attempt = 1; !result; attempt += 1) {
      try {
        result = await run();
      } catch (error) {
        // Dua kiriman berkunci sama bersamaan: yang kalah bisa gagal karena kunci, stok, atau saldo; hasilnya tetap penukaran yang menang.
        const menang = await this.replayRedemption(rewardId, membershipId, clientRequestId);
        if (menang) return menang;
        if (!isCodeCollision(error) || attempt >= CODE_ATTEMPTS) throw error;
      }
    }
    const { reward, redemption, balanceAfter } = result;

    // B6: notifikasi ke warga dan ke pemroses yang berhak (pengurus komunitas untuk AMBIL_DI_KOMUNITAS; admin global untuk DIGITAL/PARTNER).
    void this.notifications
      .notify(
        memberInfo.userId,
        'SYSTEM',
        'Penukaran poin berhasil',
        `Anda menukar ${reward.costPoints.toLocaleString('id-ID')} poin dengan ${reward.name}. Menunggu diproses.`,
        { redemptionId: redemption.id, rewardId }
      )
      .catch(() => undefined);

    void this.notifyProcessorsOnRedeem(redemption.id, reward, memberInfo).catch(() => undefined);

    return {
      redemptionId: redemption.id,
      rewardName: reward.name,
      pointsSpent: redemption.pointsSpent,
      balanceAfter,
      status: redemption.status as RedemptionStatus,
      code: redemption.code as string
    };
  }

  private async notifyProcessorsOnRedeem(
    redemptionId: string,
    reward: { id: string; name: string; fulfillmentMethod: RewardFulfillmentMethod },
    memberInfo: { userId: string; komunitasId: string; user: { name: string }; komunitas: { name: string } }
  ): Promise<void> {
    if (reward.fulfillmentMethod === RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS) {
      const pengurusList = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId: memberInfo.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
        select: { userId: true }
      });
      const recipientIds = [...new Set(pengurusList.map((p) => p.userId))].filter((uid) => uid !== memberInfo.userId);
      for (const uid of recipientIds) {
        await this.notifications.notify(
          uid,
          'SYSTEM',
          'Penukaran hadiah baru',
          `${memberInfo.user.name} menukar poin dengan ${reward.name} (diambil di komunitas). Silakan serahkan dan tandai selesai.`,
          { redemptionId, rewardId: reward.id, komunitasId: memberInfo.komunitasId }
        );
      }
      return;
    }

    const admins = await this.prisma.globalRoleAssignment.findMany({
      where: { user: { status: 'ACTIVE', deletedAt: null } },
      select: { userId: true }
    });
    const methodLabel = reward.fulfillmentMethod === RewardFulfillmentMethod.DIGITAL ? 'dikirim digital' : 'diurus partner';
    const recipientIds = [...new Set(admins.map((a) => a.userId))].filter((uid) => uid !== memberInfo.userId);
    for (const uid of recipientIds) {
      await this.notifications.notify(
        uid,
        'SYSTEM',
        'Penukaran hadiah perlu diproses',
        `${memberInfo.user.name} (${memberInfo.komunitas.name}) menukar poin dengan ${reward.name} (${methodLabel}).`,
        { redemptionId, rewardId: reward.id, komunitasId: memberInfo.komunitasId }
      );
    }
  }

  async findRedemptions(membershipId: string, user: AuthUser, page = 1, pageSize = 20): Promise<PaginatedData<RedemptionSummaryWithCode>> {
    // B-2: tanpa membershipId (mis. Admin yang memanggil tanpa parameter) = 400 jelas, bukan 500; daftar per komunitas ada di /rewards/redemptions/manage.
    if (typeof membershipId !== 'string' || membershipId.trim() === '') {
      throw new BadRequestException(
        'membershipId wajib diisi. Untuk daftar penukaran per komunitas (Admin/Pengurus) gunakan /rewards/redemptions/manage'
      );
    }
    if (!Number.isInteger(page) || page < 1 || page > 100_000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new BadRequestException('page dan pageSize harus bilangan bulat positif (page maksimal 100000, pageSize maksimal 100)');
    }
    await this.assertOwnership(user, membershipId);
    const [rows, total] = await Promise.all([
      this.prisma.rewardRedemption.findMany({
        where: { membershipId },
        include: REDEMPTION_INCLUDE,
        orderBy: { redeemedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.rewardRedemption.count({ where: { membershipId } })
    ]);
    return { items: rows.map((r) => this.toRedemptionSummary(r)), total, page, pageSize };
  }

  /** Keputusan tim No. 12 (B2): daftar penukaran untuk diproses. Pengurus: komunitasnya & AMBIL_DI_KOMUNITAS saja; Admin: semua. */
  async findManagedRedemptions(query: QueryManageRedemptionsDto, user: AuthUser): Promise<PaginatedData<ManagedRedemptionWithCode>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    let komunitasFilter: Prisma.KomunitasMembershipWhereInput | undefined;
    let methodFilter: RewardFulfillmentMethod | undefined = query.method;

    if (user.globalRole) {
      // Butir 8: Admin Wilayah hanya melihat penukaran anggota komunitas sewilayah (komunitasId luar wilayah -> 403).
      const regionScope = await adminRegionScopeFilter(this.prisma, user);
      if (query.komunitasId) {
        await assertAdminRegionForKomunitas(this.prisma, user, query.komunitasId);
        komunitasFilter = { komunitasId: query.komunitasId };
      } else if (regionScope) {
        komunitasFilter = { komunitas: komunitasInRegion(regionScope) };
      }
    } else {
      const pengurusKomunitasIds = user.memberships.filter((m) => m.role === 'PENGURUS').map((m) => m.komunitasId);
      if (pengurusKomunitasIds.length === 0) {
        throw new ForbiddenException('Hanya petugas komunitas atau admin yang dapat mengelola penukaran hadiah');
      }
      if (query.komunitasId && !pengurusKomunitasIds.includes(query.komunitasId)) {
        throw new ForbiddenException('Anda tidak memiliki akses mengelola penukaran hadiah komunitas lain');
      }
      if (query.method && query.method !== RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS) {
        throw new ForbiddenException('Petugas komunitas hanya dapat memproses hadiah yang diambil di komunitas');
      }
      komunitasFilter = { komunitasId: query.komunitasId ? query.komunitasId : { in: pengurusKomunitasIds } };
      methodFilter = RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS;
    }

    const where: Prisma.RewardRedemptionWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(komunitasFilter ? { membership: komunitasFilter } : {}),
      ...(methodFilter ? { reward: { fulfillmentMethod: methodFilter } } : {})
    };

    const [rows, total] = await Promise.all([
      this.prisma.rewardRedemption.findMany({
        where,
        include: REDEMPTION_INCLUDE,
        orderBy: { redeemedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.rewardRedemption.count({ where })
    ]);

    const names = await this.processorNames(rows);
    return { items: rows.map((r) => this.toManagedSummary(r, names)), total, page, pageSize };
  }

  private async processorNames(rows: { fulfilledById: string | null; cancelledById: string | null }[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.flatMap((r) => [r.fulfilledById, r.cancelledById]).filter((x): x is string => !!x))];
    if (ids.length === 0) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  /** Keputusan tim No. 12 (B2, B3, B5, B6, B7): serahkan / kirim / tandai selesai penukaran PENDING secara atomik. */
  async fulfillRedemption(id: string, dto: FulfillRedemptionDto, user: AuthUser): Promise<ManagedRedemptionWithCode> {
    const existing = await this.prisma.rewardRedemption.findUnique({ where: { id }, include: REDEMPTION_INCLUDE });
    if (!existing) throw new NotFoundException('Penukaran hadiah tidak ditemukan');

    const method = existing.reward.fulfillmentMethod;
    if (!(await this.canProcess(user, method, existing.membership.komunitasId))) {
      throw new ForbiddenException(
        method === RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS
          ? 'Hanya petugas komunitas warga ini atau admin yang dapat menyerahkan hadiah ini'
          : 'Hadiah digital atau partner hanya dapat diproses oleh admin'
      );
    }

    const note = dto.deliveryNote?.trim() ?? '';
    if (method === RewardFulfillmentMethod.DIGITAL && note.length === 0) {
      throw new BadRequestException('Kode atau keterangan pengiriman wajib diisi untuk hadiah digital');
    }
    if (note.length > 500) {
      throw new BadRequestException('Kode atau keterangan pengiriman maksimal 500 karakter');
    }

    const auditAction =
      method === RewardFulfillmentMethod.DIGITAL
        ? 'REWARD_REDEMPTION_SENT'
        : method === RewardFulfillmentMethod.PARTNER
          ? 'REWARD_REDEMPTION_COMPLETED'
          : 'REWARD_REDEMPTION_HANDED_OVER';

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.rewardRedemption.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'FULFILLED',
          fulfilledAt: new Date(),
          fulfilledById: user.id,
          deliveryNote: note || null
        }
      });
      if (count !== 1) {
        throw new BadRequestException('Penukaran ini sudah selesai atau sudah dibatalkan.');
      }

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: auditAction,
          entityType: 'RewardRedemption',
          entityId: id,
          komunitasId: existing.membership.komunitasId,
          diff: {
            method,
            rewardId: existing.rewardId,
            komunitasId: existing.membership.komunitasId,
            hasDeliveryNote: note.length > 0
          } as never
        }
      });

      return tx.rewardRedemption.findUniqueOrThrow({ where: { id }, include: REDEMPTION_INCLUDE });
    });

    // B5 & B6: deliveryNote TIDAK boleh masuk teks notifikasi.
    const notifTitle =
      method === RewardFulfillmentMethod.DIGITAL
        ? 'Hadiah digital telah dikirim'
        : method === RewardFulfillmentMethod.PARTNER
          ? 'Hadiah telah selesai diproses'
          : 'Hadiah telah diserahkan';
    const notifBody =
      method === RewardFulfillmentMethod.DIGITAL
        ? `Hadiah ${updated.reward.name} sudah dikirim. Buka menu Penukaran untuk melihat kode atau keterangan pengiriman.`
        : method === RewardFulfillmentMethod.PARTNER
          ? `Hadiah ${updated.reward.name} telah ditandai selesai oleh admin.${note ? ' Lihat keterangan di menu Penukaran.' : ''}`
          : `Hadiah ${updated.reward.name} sudah ditandai diserahkan.`;

    void this.notifications
      .notify(updated.membership.userId, 'SYSTEM', notifTitle, notifBody, {
        redemptionId: updated.id,
        rewardId: updated.rewardId
      })
      .catch(() => undefined);

    return this.toManagedSummary(updated, await this.processorNames([updated]));
  }

  /** Keputusan tim No. 12 (B3, B4, B6, B7): batalkan penukaran PENDING secara atomik, kembalikan poin & stok +1. */
  async cancelRedemption(id: string, dto: CancelRedemptionDto, user: AuthUser): Promise<ManagedRedemptionWithCode> {
    const existing = await this.prisma.rewardRedemption.findUnique({ where: { id }, include: REDEMPTION_INCLUDE });
    if (!existing) throw new NotFoundException('Penukaran hadiah tidak ditemukan');

    const isOwner = user.memberships.some((m) => m.membershipId === existing.membershipId);
    const isProcessor = await this.canProcess(user, existing.reward.fulfillmentMethod, existing.membership.komunitasId);
    if (!isOwner && !isProcessor) {
      throw new ForbiddenException('Anda tidak berhak membatalkan penukaran hadiah ini');
    }

    // Admin A1 (C8): admin global (bukan pemilik) wajib beralasan 5..300; selain itu aturan lama.
    const adminCancel = !isOwner && isAdminActor(user);
    const reason = adminCancel ? (adminReason(user, dto.reason) ?? '') : (dto.reason?.trim() ?? '');
    if (!isOwner && reason.length === 0) {
      throw new BadRequestException('Alasan pembatalan wajib diisi');
    }
    if (reason.length > 300) {
      throw new BadRequestException('Alasan pembatalan maksimal 300 karakter');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.rewardRedemption.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledById: user.id,
          cancelReason: reason || null
        }
      });
      if (count !== 1) {
        throw new BadRequestException('Penukaran yang sudah selesai atau sudah dibatalkan tidak bisa dibatalkan.');
      }

      await this.pointsWalletService.adjustPoints(
        existing.membershipId,
        existing.pointsSpent,
        `Pengembalian poin: penukaran ${existing.reward.name} dibatalkan`,
        tx,
        existing.id
      );

      await tx.rewardCatalogItem.updateMany({
        where: { id: existing.rewardId, stock: { not: null } },
        data: { stock: { increment: 1 } }
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'REWARD_REDEMPTION_CANCELLED',
          entityType: 'RewardRedemption',
          entityId: id,
          komunitasId: existing.membership.komunitasId,
          diff: {
            byOwner: isOwner,
            ...(adminCancel ? { byAdmin: true } : {}),
            reason: reason || null,
            pointsRefunded: existing.pointsSpent,
            rewardId: existing.rewardId,
            komunitasId: existing.membership.komunitasId
          } as never
        }
      });

      return tx.rewardRedemption.findUniqueOrThrow({ where: { id }, include: REDEMPTION_INCLUDE });
    });

    if (adminCancel) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        existing.membership.komunitasId,
        `pembatalan penukaran hadiah ${existing.reward.name}`,
        reason,
        {
          action: 'REWARD_REDEMPTION_CANCELLED',
          redemptionId: id
        }
      );
    }
    // B6: notifikasi batal ke warga, sertakan alasan batal bila ada.
    const reasonText = reason ? ` Alasan: ${reason}.` : '';
    void this.notifications
      .notify(
        updated.membership.userId,
        'SYSTEM',
        'Penukaran hadiah dibatalkan',
        `Penukaran ${updated.reward.name} dibatalkan.${reasonText} ${updated.pointsSpent.toLocaleString('id-ID')} poin dikembalikan ke saldo Anda.`,
        { redemptionId: updated.id, rewardId: updated.rewardId }
      )
      .catch(() => undefined);

    return this.toManagedSummary(updated, await this.processorNames([updated]));
  }

  /** Detail satu penukaran: pemilik keanggotaan, atau staf yang berhak memproses (Pengurus komunitas / Admin sewilayah). */
  async findRedemption(id: string, user: AuthUser): Promise<ManagedRedemptionWithCode> {
    const row = await this.prisma.rewardRedemption.findUnique({ where: { id }, include: REDEMPTION_INCLUDE });
    if (!row) throw new NotFoundException('Penukaran hadiah tidak ditemukan');
    const isOwner = user.memberships.some((m) => m.membershipId === row.membershipId);
    if (!isOwner && !(await this.canProcess(user, row.reward.fulfillmentMethod, row.membership.komunitasId))) {
      throw new ForbiddenException('Anda tidak berhak melihat penukaran hadiah ini');
    }
    return this.toManagedSummary(row, await this.processorNames([row]));
  }

  /**
   * Verifikasi kode oleh staf: anggota menunjukkan kode, Pengurus komunitasnya (atau Admin sewilayah) mencari lewat kode ini,
   * lalu menandai Sudah diambil lewat `POST /rewards/redemptions/:id/fulfill`. Hanya baca.
   */
  async findRedemptionByCode(rawCode: string, user: AuthUser): Promise<ManagedRedemptionWithCode> {
    const code = rawCode.trim().toUpperCase();
    const row = code ? await this.prisma.rewardRedemption.findUnique({ where: { code }, include: REDEMPTION_INCLUDE }) : null;
    if (!row) throw new NotFoundException('Kode penukaran tidak ditemukan');
    if (!(await this.canProcess(user, row.reward.fulfillmentMethod, row.membership.komunitasId))) {
      throw new ForbiddenException('Anda tidak berhak memproses penukaran dengan kode ini');
    }
    return this.toManagedSummary(row, await this.processorNames([row]));
  }

  private async canProcess(user: AuthUser, method: RewardFulfillmentMethod, komunitasId: string): Promise<boolean> {
    // Butir 8: Admin Wilayah hanya memproses/membatalkan penukaran anggota komunitas sewilayah.
    if (user.globalRole) {
      try {
        await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);
        return true;
      } catch (e) {
        // Butir 2: pesan "belum memiliki wilayah tugas" diteruskan apa adanya; 403 luar wilayah tetap jadi "tidak boleh memproses".
        if (e instanceof ForbiddenException && e.message !== ADMIN_WILAYAH_TANPA_WILAYAH_MESSAGE) return false;
        throw e;
      }
    }
    if (method !== RewardFulfillmentMethod.AMBIL_DI_KOMUNITAS) return false;
    return user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
  }

  private toRedemptionSummary(r: RedemptionRow): RedemptionSummaryWithCode {
    return {
      id: r.id,
      membershipId: r.membershipId,
      rewardId: r.rewardId,
      pointsSpent: r.pointsSpent,
      status: r.status as RedemptionStatus,
      redeemedAt: r.redeemedAt.toISOString(),
      fulfilledAt: r.fulfilledAt?.toISOString() ?? null,
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      cancelReason: r.cancelReason ?? null,
      deliveryNote: r.deliveryNote ?? null,
      fulfillmentMethod: r.reward.fulfillmentMethod as SharedRewardFulfillmentMethod,
      fulfillmentInfo: r.reward.fulfillmentInfo ?? null,
      provider: r.reward.provider ?? null,
      code: r.code ?? null,
      reward: {
        id: r.reward.id,
        name: r.reward.name,
        category: r.reward.category as SharedRewardCategory,
        fulfillmentMethod: r.reward.fulfillmentMethod as SharedRewardFulfillmentMethod,
        fulfillmentInfo: r.reward.fulfillmentInfo ?? null,
        provider: r.reward.provider ?? null,
        imageUrl: r.reward.imageUrl ?? null
      }
    };
  }

  private toManagedSummary(r: RedemptionRow, names: Map<string, string> = new Map()): ManagedRedemptionWithCode {
    return {
      ...this.toRedemptionSummary(r),
      fulfilledByName: r.fulfilledById ? (names.get(r.fulfilledById) ?? null) : null,
      cancelledByName: r.cancelledById ? (names.get(r.cancelledById) ?? null) : null,
      anggotaName: r.membership.user.name,
      komunitasId: r.membership.komunitas.id,
      komunitasName: r.membership.komunitas.name
    };
  }

  private async assertOwnership(user: AuthUser, membershipId: string) {
    if (user.globalRole) {
      // Butir 8: admin global dengan regionScope hanya boleh bertindak atas keanggotaan di komunitas sewilayah.
      const m = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { komunitasId: true } });
      if (!m) throw new NotFoundException('Keanggotaan tidak ditemukan');
      await assertAdminRegionForKomunitas(this.prisma, user, m.komunitasId);
      return;
    }
    const owns = user.memberships.some((m) => m.membershipId === membershipId);
    if (!owns) throw new ForbiddenException('Anda tidak memiliki akses ke membership ini');
  }
}
