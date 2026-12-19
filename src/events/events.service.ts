import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { assertNotAdminWilayah, komunitasInRegion, komunitasIdsInRegion } from '../common/admin-wilayah';
import { waUrl } from '../market/market-phone';
import { adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { NotificationsService } from '../notifications/notifications.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { changedFields } from '../audit-log/audit-diff';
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
import { PrismaService } from '../prisma/prisma.service';
import { CreateEventDto } from './dto/create-event.dto';
import { ListEventsQueryDto } from './dto/list-events-query.dto';
import { RegisterEventDto } from './dto/register-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';

const PRISMA_UNIQUE_CONSTRAINT_ERROR = 'P2002';

const MSG_EVENT_BELUM_MULAI = 'Event belum dimulai. Kehadiran dan poin baru bisa diproses setelah waktu mulai.';

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly pointRules: PointRulesService,
    // UI09: notifikasi pendaftaran dan poin event. Opsional supaya pemakai lama tetap bisa membuat service tanpa notifikasi.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>
  ) {}

  /** Setelah commit; kegagalan notifikasi hanya dicatat. */
  private async notifyMember(membershipId: string, title: string, body: string, eventId: string) {
    if (!this.notifications) return;
    try {
      const m = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { userId: true } });
      if (m) await this.notifications.notify(m.userId, 'EVENT', title, body, { eventId });
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi event ${eventId}: ${(err as Error).message}`);
    }
  }

  /**
   * Lingkup event yang boleh dilihat pemanggil. Anggota/staf: event global + event komunitas tempat ia anggota aktif (`komunitasId`
   * persempit ke satu komunitas; bukan komunitasnya 403). Admin global: semua; Admin Wilayah: global + komunitas sewilayah
   * (komunitasId luar wilayah 403, tanpa wilayah 403).
   */
  private async eventScopeWhere(user: AuthUser, komunitasId?: string): Promise<Prisma.EventWhereInput> {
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

  /**
   * Admin Wilayah: id komunitas sewilayah, untuk menyaring peserta event Global (peserta komunitas luar wilayah tidak boleh terbaca).
   * null = tanpa saringan (bukan admin global atau Super Admin). Admin Wilayah tanpa wilayah: 403 lewat `adminRegionScopeFilter`.
   */
  private async regionKomunitasIds(user?: AuthUser): Promise<Set<string> | null> {
    if (!user?.globalRole) return null;
    const region = await adminRegionScopeFilter(this.prisma, user);
    return region ? new Set(await komunitasIdsInRegion(this.prisma, region)) : null;
  }

  /** Event ini boleh dibaca pemanggil (lihat `eventScopeWhere`); 403 bila event komunitas lain. */
  private async assertEventVisible(event: { komunitasId: string | null }, user: AuthUser): Promise<void> {
    if (!event.komunitasId) return;
    if (user.globalRole) {
      await assertAdminRegionForKomunitas(this.prisma, user, event.komunitasId);
      return;
    }
    if (!user.memberships.some((m) => m.komunitasId === event.komunitasId)) {
      throw new ForbiddenException('Event ini hanya untuk anggota komunitas lain');
    }
  }

  /** Lencana lingkup + ringkasan kehadiran, dipakai daftar dan detail. "Hadir" = peserta ditandai staf (qualifiedAt), bukan klaim sendiri. */
  private participation(
    e: { capacity: number | null; participants: { membershipId: string; registeredAt: Date; qualifiedAt: Date | null }[] },
    membershipIds: Set<string>
  ) {
    const mine = e.participants.find((p) => membershipIds.has(p.membershipId));
    const participantCount = e.participants.length;
    return {
      participantCount,
      seatsLeft: e.capacity === null ? null : Math.max(0, e.capacity - participantCount),
      attendedCount: e.participants.filter((p) => p.qualifiedAt !== null).length,
      isRegistered: !!mine,
      registeredAt: mine?.registeredAt ?? null,
      attended: !!mine?.qualifiedAt,
      attendedAt: mine?.qualifiedAt ?? null
    };
  }

  /** "Yang perlu dibawa": teks bebas satu butir per baris -> daftar (kosong dibuang). */
  private bringList(text: string | null): string[] {
    return (text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /** Status event: DIBATALKAN > SELESAI > BERLANGSUNG > AKAN_DATANG. Tanpa `endsAt`, event dianggap berlangsung 3 jam sejak mulai. */
  private eventStatus(e: { startsAt: Date; endsAt: Date | null; cancelledAt: Date | null }, now = Date.now()) {
    if (e.cancelledAt) return 'DIBATALKAN' as const;
    const end = e.endsAt ? e.endsAt.getTime() : e.startsAt.getTime() + 3 * 3_600_000;
    if (end < now) return 'SELESAI' as const;
    if (e.startsAt.getTime() <= now) return 'BERLANGSUNG' as const;
    return 'AKAN_DATANG' as const;
  }

  /** Avatar peserta untuk anggota: maks 3 (urut daftar), hanya inisial dan nama depan; tanpa id, nomor, atau komunitas. */
  private participantPreview(participants: { registeredAt: Date; membership?: { user: { name: string } } }[]) {
    return [...participants]
      .sort((a, b) => a.registeredAt.getTime() - b.registeredAt.getTime())
      .slice(0, 3)
      .map((p) => {
        const first = (p.membership?.user.name ?? '').trim().split(/\s+/)[0] ?? '';
        return { initial: first.charAt(0).toUpperCase(), firstName: first };
      });
  }

  /**
   * Penyelenggara + narahubung untuk detail anggota. Peran = peran pembuat (ADMIN bila pembuat memegang peran global atau event global;
   * selain itu PENGURUS). Narahubung = narahubung komunitas event (turunan yang sama dengan profil komunitas: override teks, lalu anggota
   * narahubung aktif; nomor hanya bila publik). Hanya `waUrl` yang dikirim, bukan nomor mentah. Event global: tanpa narahubung.
   */
  private async organizerInfo(event: { komunitasId: string | null; createdById: string | null }) {
    const creator = event.createdById
      ? await this.prisma.user.findUnique({
          where: { id: event.createdById },
          select: { name: true, globalRoles: { select: { id: true }, take: 1 } }
        })
      : null;
    const role: 'ADMIN' | 'PENGURUS' = !event.komunitasId || (creator?.globalRoles.length ?? 0) > 0 ? 'ADMIN' : 'PENGURUS';
    let contact: { name: string | null; waUrl: string | null } | null = null;
    if (event.komunitasId) {
      const k = await this.prisma.komunitas.findUnique({
        where: { id: event.komunitasId },
        select: {
          contactName: true,
          contactPhone: true,
          contactMembership: { select: { status: true, user: { select: { name: true, phone: true, phonePublic: true } } } }
        }
      });
      if (k) {
        const cm = k.contactMembership && k.contactMembership.status === 'ACTIVE' ? k.contactMembership : null;
        const name = k.contactName?.trim() || cm?.user.name || null;
        const phone = k.contactPhone?.trim() || (cm?.user.phonePublic ? cm.user.phone : null) || null;
        contact = { name, waUrl: waUrl(phone) };
      }
    }
    return { organizer: { role, name: creator?.name ?? null }, contact };
  }

  async list(query: ListEventsQueryDto, user: AuthUser) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 20;
    const now = new Date();

    // Dibatalkan masuk Riwayat (past), bukan Akan datang, walau jadwalnya belum lewat.
    const timeWhere: Prisma.EventWhereInput =
      query.when === 'upcoming'
        ? { startsAt: { gte: now }, cancelledAt: null }
        : query.when === 'past'
          ? { OR: [{ startsAt: { lt: now } }, { cancelledAt: { not: null } }] }
          : {};
    const scopeWhere = await this.eventScopeWhere(user, query.komunitasId);
    const lingkup = query.scope === 'GLOBAL' ? { komunitasId: null } : query.scope === 'KOMUNITAS' ? { komunitasId: { not: null } } : {};
    const where: Prisma.EventWhereInput = { AND: [scopeWhere, timeWhere, lingkup] };
    const membershipIds = new Set(user.memberships.map((m) => m.membershipId));

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        orderBy: { startsAt: query.when === 'past' ? 'desc' : 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          komunitas: { select: { name: true } },
          participants: {
            select: {
              membershipId: true,
              registeredAt: true,
              qualifiedAt: true,
              membership: { select: { komunitasId: true, user: { select: { name: true } } } }
            }
          }
        }
      }),
      this.prisma.event.count({ where })
    ]);

    // Peran penyelenggara per event (satu kueri untuk semua pembuat di halaman ini).
    const creatorIds = [...new Set(events.map((e) => e.createdById).filter((x): x is string => !!x))];
    const globalCreators = new Set(
      creatorIds.length
        ? (await this.prisma.globalRoleAssignment.findMany({ where: { userId: { in: creatorIds } }, select: { userId: true } })).map(
            (g) => g.userId
          )
        : []
    );

    const regionIds = await this.regionKomunitasIds(user);
    if (regionIds) for (const e of events) e.participants = e.participants.filter((p) => regionIds.has(p.membership.komunitasId));

    const items = events.map((e) => ({
      id: e.id,
      title: e.title,
      description: e.description,
      location: e.location,
      startsAt: e.startsAt,
      endsAt: e.endsAt,
      pointsReward: e.pointsReward,
      pointsAwardedAt: e.pointsAwardedAt,
      capacity: e.capacity,
      komunitasCount: new Set(e.participants.map((p) => p.membership.komunitasId)).size,
      // Lencana lingkup (ADITIF): GLOBAL (dibuat Admin) atau KOMUNITAS (dibuat Pengurus).
      scope: e.komunitasId ? ('KOMUNITAS' as const) : ('GLOBAL' as const),
      komunitasId: e.komunitasId,
      komunitasName: e.komunitas?.name ?? null,
      // ADITIF (PWA Anggota 1.0): status turunan, pembatalan, bawaan, penyelenggara, avatar peserta.
      status: this.eventStatus(e, now.getTime()),
      cancelledAt: e.cancelledAt,
      cancelReason: e.cancelReason,
      bringItems: e.bringItems,
      bringList: this.bringList(e.bringItems),
      organizerRole: !e.komunitasId || (e.createdById && globalCreators.has(e.createdById)) ? ('ADMIN' as const) : ('PENGURUS' as const),
      // Pengurus tahap 6: label "Dibuat oleh Admin" dan penentu hak ubah/batal Pengurus (null = event lama tanpa pembuat tercatat).
      dibuatOleh: this.dibuatOleh(e, globalCreators),
      participantPreview: this.participantPreview(e.participants),
      ...this.participation(e, membershipIds)
    }));

    return { items, total, page, pageSize };
  }

  /**
   * Detail event untuk anggota (dan staf): satu event yang terlihat oleh pemanggil, tanpa daftar peserta.
   * `attended`/`attendedAt` = kehadiran saya yang dicatat staf (Pengurus komunitas atau Admin).
   */
  async detail(id: string, user: AuthUser) {
    const event = await this.prisma.event.findUnique({
      where: { id },
      include: {
        komunitas: { select: { name: true } },
        participants: {
          select: {
            membershipId: true,
            registeredAt: true,
            qualifiedAt: true,
            membership: { select: { komunitasId: true, user: { select: { name: true } } } }
          }
        }
      }
    });
    if (!event) throw new NotFoundException('Event tidak ditemukan');
    await this.assertEventVisible(event, user);
    const regionIds = await this.regionKomunitasIds(user);
    if (regionIds) event.participants = event.participants.filter((p) => regionIds.has(p.membership.komunitasId));
    const organizer = await this.organizerInfo(event);
    const now = Date.now();
    const membershipIds = new Set(user.memberships.map((m) => m.membershipId));
    const p = this.participation(event, membershipIds);
    const hasStarted = event.startsAt.getTime() <= now;
    return {
      id: event.id,
      title: event.title,
      description: event.description,
      location: event.location,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      pointsReward: event.pointsReward,
      pointsAwardedAt: event.pointsAwardedAt,
      capacity: event.capacity,
      scope: event.komunitasId ? ('KOMUNITAS' as const) : ('GLOBAL' as const),
      komunitasId: event.komunitasId,
      komunitasName: event.komunitas?.name ?? null,
      hasStarted,
      hasEnded: event.endsAt ? event.endsAt.getTime() < now : null,
      isFull: p.seatsLeft === 0,
      registrationOpen: !hasStarted && p.seatsLeft !== 0 && !event.cancelledAt,
      // ADITIF (PWA Anggota 1.0)
      status: this.eventStatus(event, now),
      cancelledAt: event.cancelledAt,
      cancelReason: event.cancelReason,
      bringItems: event.bringItems,
      bringList: this.bringList(event.bringItems),
      organizer: organizer.organizer,
      dibuatOleh: this.dibuatOleh(event, await this.adminCreatorIds([event.createdById])),
      contact: organizer.contact,
      participantPreview: this.participantPreview(event.participants),
      ...p
    };
  }

  async findOne(id: string, user?: AuthUser) {
    const isAdmin = !!user?.globalRole;
    const pengurusKomunitasIds = new Set((user?.memberships ?? []).filter((m) => m.role === 'PENGURUS').map((m) => m.komunitasId));
    if (user && !isAdmin && pengurusKomunitasIds.size === 0) {
      throw new ForbiddenException('Hanya petugas komunitas atau admin yang dapat melihat daftar peserta event');
    }

    const event = await this.prisma.event.findUnique({
      where: { id },
      include: {
        participants: {
          orderBy: { registeredAt: 'asc' },
          include: {
            membership: {
              select: {
                id: true,
                komunitasId: true,
                memberCode: true,
                komunitas: { select: { name: true } },
                user: { select: { name: true } }
              }
            }
          }
        }
      }
    });
    if (!event) {
      throw new NotFoundException('Event tidak ditemukan');
    }
    // Event komunitas: daftar peserta hanya untuk Pengurus komunitas itu atau Admin yang berwenang atas wilayahnya.
    if (user && event.komunitasId) {
      if (isAdmin) await assertAdminRegionForKomunitas(this.prisma, user, event.komunitasId);
      else if (!pengurusKomunitasIds.has(event.komunitasId)) throw new ForbiddenException('Event ini hanya untuk komunitas lain');
    }
    const regionIds = await this.regionKomunitasIds(user);
    if (regionIds) return { ...event, participants: event.participants.filter((p) => regionIds.has(p.membership.komunitasId)) };
    if (user && !isAdmin) {
      return {
        ...event,
        participants: event.participants.filter((p) => pengurusKomunitasIds.has(p.membership.komunitasId))
      };
    }
    return event;
  }

  /**
   * Butir 8: event global (tanpa komunitasId) baca-saja untuk Admin Wilayah (REGIONAL_ADMIN dengan regionScope -> 403).
   * `actorId` opsional supaya pemanggil lama tanpa pelaku tetap bekerja; controller selalu mengirimnya.
   */
  private async assertEventWritable(actorId?: string) {
    if (!actorId) return;
    await assertNotAdminWilayah(this.prisma, actorId, 'Event global hanya dapat diubah Super Admin; Admin Wilayah hanya dapat melihat');
  }

  /** Pembuat yang memegang peran global (Admin). Pembuat NULL (event lama) bukan Admin. */
  private async adminCreatorIds(createdByIds: (string | null)[]): Promise<Set<string>> {
    const ids = [...new Set(createdByIds.filter((x): x is string => !!x))];
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.globalRoleAssignment.findMany({ where: { userId: { in: ids } }, select: { userId: true } });
    return new Set(rows.map((r) => r.userId));
  }

  /** Pengurus tahap 6: ADMIN (event global atau pembuat pemegang peran global), PENGURUS, atau null (event komunitas lama tanpa pembuat). */
  private dibuatOleh(e: { komunitasId: string | null; createdById: string | null }, admins: Set<string>): 'ADMIN' | 'PENGURUS' | null {
    if (!e.komunitasId) return 'ADMIN';
    if (!e.createdById) return null;
    return admins.has(e.createdById) ? 'ADMIN' : 'PENGURUS';
  }

  /**
   * Siapa boleh mengelola event menurut lingkupnya. Global (komunitasId null): hanya Admin (Admin Wilayah 403 lewat `assertEventWritable`).
   * Per komunitas: Pengurus komunitas itu, atau Admin yang berwenang atas wilayah komunitas itu.
   * Tanpa `user` (pemanggil lama: rute dijaga RolesGuard): diperlakukan sebagai admin global.
   */
  private async assertCanManage(komunitasId: string | null, actorId?: string, user?: AuthUser, existing?: { createdById: string | null }) {
    if (komunitasId === null) {
      if (user && !user.globalRole)
        throw new ForbiddenException('Event global hanya dapat dikelola Admin; Pengurus hanya dapat melihatnya');
      await this.assertEventWritable(actorId);
      return;
    }
    if (user && !user.globalRole) {
      if (!user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS')) {
        throw new ForbiddenException('Hanya Pengurus komunitas ini atau Admin yang dapat mengelola event komunitas');
      }
      // Keputusan pemilik 12 Des No. 1: event komunitas buatan Admin hanya dilihat Pengurus (plus centang hadir). Event lama tanpa pembuat tetap dikelola Pengurus.
      if (existing?.createdById && (await this.adminCreatorIds([existing.createdById])).has(existing.createdById)) {
        throw new ForbiddenException(
          'Event ini dibuat Admin. Pengurus hanya dapat melihat dan mencentang kehadiran; ubah atau batal oleh Admin'
        );
      }
      return;
    }
    if (actorId) await assertAdminRegionForKomunitas(this.prisma, { id: actorId, globalRole: true }, komunitasId);
  }

  /**
   * Keputusan pemilik 12 Des No. 2: Pengurus menentukan poin event komunitasnya, paling banyak `Komunitas.eventPointsMax` (bawaan 100,
   * diatur Admin). Admin tidak dikenai batas ini. Nilai yang tidak berubah tidak diperiksa ulang.
   */
  private async assertPengurusPoints(
    user: AuthUser | undefined,
    komunitasId: string | null,
    pointsReward: number | undefined,
    current = 0
  ) {
    if (!user || user.globalRole || pointsReward === undefined || pointsReward === current) return;
    if (!komunitasId) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { eventPointsMax: true } });
    const max = k?.eventPointsMax ?? 100;
    if (pointsReward > max) {
      throw new BadRequestException(`Poin event maksimal ${max} per peserta (batas komunitas ini, diatur Admin)`);
    }
  }

  /**
   * Admin A4-D1: Admin yang mengubah/menghapus/membatalkan/membagikan poin event KOMUNITAS buatan Pengurus (atau tanpa pembuat) wajib
   * beralasan 5..300 dan Pengurus komunitas itu diberi notifikasi. Event global dan event buatan Admin: alasan opsional, tanpa notifikasi.
   */
  private async adminGate(
    user: AuthUser | undefined,
    event: { komunitasId: string | null; createdById: string | null },
    rawReason: string | null | undefined
  ): Promise<{ admin: boolean; notify: boolean; reason: string | null }> {
    if (!user || !isAdminActor(user)) return { admin: false, notify: false, reason: null };
    const byPengurus = !!event.komunitasId && this.dibuatOleh(event, await this.adminCreatorIds([event.createdById])) !== 'ADMIN';
    if (byPengurus) return { admin: true, notify: true, reason: adminReason(user, rawReason) };
    const v = (rawReason ?? '').trim();
    return { admin: true, notify: false, reason: v ? v.slice(0, 300) : null };
  }

  async create(dto: CreateEventDto, actorId?: string, user?: AuthUser) {
    const komunitasId = dto.komunitasId ?? null;
    if (komunitasId) {
      const exists = await this.prisma.komunitas.findFirst({ where: { id: komunitasId, deletedAt: null }, select: { id: true } });
      if (!exists) throw new NotFoundException('Komunitas tidak ditemukan');
    }
    await this.assertCanManage(komunitasId, actorId, user);
    await this.assertPengurusPoints(user, komunitasId, dto.pointsReward);
    const startsAt = new Date(dto.startsAt);
    if (startsAt.getTime() < Date.now()) {
      throw new BadRequestException('Waktu mulai event tidak boleh di masa lampau');
    }
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (endsAt && endsAt.getTime() < startsAt.getTime()) {
      throw new BadRequestException('Waktu selesai tidak boleh sebelum waktu mulai');
    }
    // Pengurus: poin sesuai isian (bawaan 0, batas komunitas sudah diperiksa); Admin: isian atau aturan poin bawaan.
    const pointsReward =
      user && !user.globalRole ? (dto.pointsReward ?? 0) : (dto.pointsReward ?? (await this.pointRules.get()).eventPoints);
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.event.create({
        data: {
          title: dto.title,
          description: dto.description,
          location: dto.location,
          startsAt,
          endsAt,
          pointsReward,
          capacity: dto.capacity,
          komunitasId,
          bringItems: dto.bringItems?.trim() || null,
          createdById: actorId ?? null
        }
      });
      await tx.auditLog.create({
        data: {
          actorId: actorId ?? null,
          action: 'EVENT_CREATED',
          entityType: 'Event',
          entityId: created.id,
          komunitasId,
          diff: {
            title: created.title,
            startsAt: created.startsAt.toISOString(),
            endsAt: created.endsAt?.toISOString() ?? null,
            pointsReward: created.pointsReward,
            capacity: created.capacity
          }
        }
      });
      return { ...created, dibuatOleh: this.dibuatOleh(created, await this.adminCreatorIds([created.createdById])) };
    });
  }

  async update(id: string, dto: UpdateEventDto, actorId?: string, user?: AuthUser) {
    const event = await this.prisma.event.findUnique({ where: { id } });
    if (!event) throw new NotFoundException('Event tidak ditemukan');
    await this.assertCanManage(event.komunitasId, actorId, user, event);
    const gate = await this.adminGate(user, event, dto.reason);
    if (event.cancelledAt) throw new BadRequestException('Event yang sudah dibatalkan tidak dapat diubah');
    if (event.pointsAwardedAt && dto.pointsReward !== undefined && dto.pointsReward !== event.pointsReward) {
      throw new BadRequestException('Poin event tidak dapat diubah karena poin sudah dibagikan');
    }
    await this.assertPengurusPoints(user, event.komunitasId, dto.pointsReward, event.pointsReward);

    const startsAt = dto.startsAt ? new Date(dto.startsAt) : event.startsAt;
    // An already-past event may be edited without moving its start; only reject a *new*
    // past value (>1 min away from what's stored, to tolerate datetime-local's minute precision).
    const movedStart = Math.abs(startsAt.getTime() - event.startsAt.getTime()) > 60_000;
    if (dto.startsAt && movedStart && startsAt.getTime() < Date.now()) {
      throw new BadRequestException('Waktu mulai event tidak boleh di masa lampau');
    }
    const endsAt = dto.endsAt === undefined ? event.endsAt : dto.endsAt ? new Date(dto.endsAt) : null;
    if (endsAt && endsAt.getTime() < startsAt.getTime()) {
      throw new BadRequestException('Waktu selesai tidak boleh sebelum waktu mulai');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.update({
        where: { id },
        data: {
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.location !== undefined ? { location: dto.location } : {}),
          ...(dto.startsAt !== undefined ? { startsAt } : {}),
          ...(dto.endsAt !== undefined ? { endsAt } : {}),
          ...(dto.pointsReward !== undefined ? { pointsReward: dto.pointsReward } : {}),
          ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
          ...(dto.bringItems !== undefined ? { bringItems: dto.bringItems?.trim() || null } : {})
        }
      });
      const diff = changedFields(
        event,
        {
          title: dto.title !== undefined ? updated.title : undefined,
          location: dto.location !== undefined ? updated.location : undefined,
          startsAt: dto.startsAt !== undefined ? updated.startsAt : undefined,
          endsAt: dto.endsAt !== undefined ? updated.endsAt : undefined,
          pointsReward: dto.pointsReward !== undefined ? updated.pointsReward : undefined,
          capacity: dto.capacity !== undefined ? updated.capacity : undefined
        },
        ['title', 'location', 'startsAt', 'endsAt', 'pointsReward', 'capacity']
      );
      if (dto.description !== undefined && updated.description !== event.description)
        (diff as Record<string, unknown>).description = { changed: true };
      if (Object.keys(diff).length > 0) {
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'EVENT_UPDATED',
            entityType: 'Event',
            entityId: id,
            komunitasId: event.komunitasId,
            diff: {
              ...diff,
              ...(gate.reason ? { reason: gate.reason } : {}),
              ...(gate.admin ? { byAdmin: true } : {})
            } as Prisma.InputJsonValue
          }
        });
      }
      return updated;
    });
    if (gate.notify && user && event.komunitasId) {
      await notifyPengurusAdminChange(this.prisma, user, event.komunitasId, `event ${event.title}`, gate.reason ?? '', {
        action: 'EVENT_UPDATED',
        eventId: id
      });
    }
    return result;
  }

  async remove(id: string, actorId?: string, user?: AuthUser, rawReason?: string | null) {
    const event = await this.prisma.event.findUnique({ where: { id } });
    if (!event) throw new NotFoundException('Event tidak ditemukan');
    await this.assertCanManage(event.komunitasId, actorId, user, event);
    const gate = await this.adminGate(user, event, rawReason);
    // event_participants cascade-delete via the schema relation.
    await this.prisma.$transaction(async (tx) => {
      const participantCount = await tx.eventParticipant.count({ where: { eventId: id } });
      await tx.event.delete({ where: { id } });
      await tx.auditLog.create({
        data: {
          actorId: actorId ?? null,
          action: 'EVENT_DELETED',
          entityType: 'Event',
          entityId: id,
          komunitasId: event.komunitasId,
          diff: {
            title: event.title,
            startsAt: event.startsAt.toISOString(),
            participantCount,
            ...(gate.reason ? { reason: gate.reason } : {}),
            ...(gate.admin ? { byAdmin: true } : {})
          }
        }
      });
    });
    if (gate.notify && user && event.komunitasId) {
      await notifyPengurusAdminChange(this.prisma, user, event.komunitasId, `event ${event.title} (dihapus)`, gate.reason ?? '', {
        action: 'EVENT_DELETED',
        eventId: id
      });
    }
    return { removed: true };
  }

  /**
   * UK11: peserta event selalu keanggotaan ANGGOTA, karena poin event (awardPoints) masuk ke dompet peserta dan hanya dompet
   * Anggota yang terlihat. Bila yang dikirim keanggotaan PENGURUS/PETUGAS milik pemanggil, dipakai keanggotaan ANGGOTA aktif
   * orang yang sama di komunitas yang sama; bila tidak ada, ditolak 400.
   */
  private async resolveParticipantMembership(membershipId: string, user: AuthUser): Promise<string> {
    const own = user.memberships.find((m) => m.membershipId === membershipId);
    if (!own && !user.globalRole) {
      throw new ForbiddenException('membershipId bukan milik Anda');
    }
    const target = own
      ? { userId: user.id, komunitasId: own.komunitasId, role: own.role as string }
      : await this.prisma.komunitasMembership.findUnique({
          where: { id: membershipId },
          select: { userId: true, komunitasId: true, role: true }
        });
    if (!target) {
      throw new NotFoundException('Keanggotaan tidak ditemukan');
    }
    // Butir 8: admin global yang mendaftarkan atas nama anggota hanya boleh di komunitas sewilayahnya.
    if (!own && user.globalRole) await assertAdminRegionForKomunitas(this.prisma, user, target.komunitasId);
    if (target.role === 'ANGGOTA') return membershipId;

    const anggota = await this.prisma.komunitasMembership.findFirst({
      where: { userId: target.userId, komunitasId: target.komunitasId, role: 'ANGGOTA', status: 'ACTIVE' },
      select: { id: true }
    });
    if (!anggota) {
      throw new BadRequestException(
        'Event diikuti dengan keanggotaan Anggota. Anda belum terdaftar sebagai Anggota di komunitas ini, jadi belum bisa mendaftar event.'
      );
    }
    return anggota.id;
  }

  async register(eventId: string, dto: RegisterEventDto, user: AuthUser) {
    const membershipId = await this.resolveParticipantMembership(dto.membershipId, user);

    const event = await this.prisma.event.findUnique({ where: { id: eventId }, include: { _count: { select: { participants: true } } } });
    if (!event) {
      throw new NotFoundException('Event tidak ditemukan');
    }
    // Keputusan tim No. 13: pendaftaran ditutup saat event dimulai.
    if (event.komunitasId) {
      const target = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { komunitasId: true } });
      if (target?.komunitasId !== event.komunitasId) throw new ForbiddenException('Event ini hanya untuk anggota komunitas lain');
    }
    if (event.cancelledAt) {
      throw new BadRequestException('Pendaftaran ditutup karena event dibatalkan');
    }
    if (event.startsAt.getTime() <= Date.now()) {
      throw new BadRequestException('Pendaftaran ditutup karena event sudah dimulai');
    }
    if (event.capacity !== null && event._count.participants >= event.capacity) {
      throw new ConflictException('Kapasitas event sudah penuh');
    }

    try {
      // Hitung ulang kapasitas di dalam transaksi, diserialkan per event lewat advisory lock, supaya pendaftaran serentak tidak overbooking.
      const participant = await this.prisma.$transaction(async (tx) => {
        if (event.capacity !== null) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'event-kapasitas:' + eventId})::bigint)`;
          const terisi = await tx.eventParticipant.count({ where: { eventId } });
          if (terisi >= event.capacity) throw new ConflictException('Kapasitas event sudah penuh');
        }
        return tx.eventParticipant.create({ data: { eventId, membershipId } });
      });
      const when = event.startsAt.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' });
      await this.notifyMember(
        membershipId,
        'Pendaftaran event berhasil',
        `Anda terdaftar di event "${event.title}" (${when} WIB).`,
        eventId
      );
      return participant;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === PRISMA_UNIQUE_CONSTRAINT_ERROR) {
        throw new ConflictException('Sudah terdaftar di event ini');
      }
      throw error;
    }
  }

  async unregister(eventId: string, dto: RegisterEventDto, user: AuthUser) {
    const ownsMembership = user.globalRole || user.memberships.some((m) => m.membershipId === dto.membershipId);
    if (!ownsMembership) {
      throw new ForbiddenException('membershipId bukan milik Anda');
    }

    if (user.globalRole && !user.memberships.some((m) => m.membershipId === dto.membershipId)) {
      const target = await this.prisma.komunitasMembership.findUnique({ where: { id: dto.membershipId }, select: { komunitasId: true } });
      if (target) await assertAdminRegionForKomunitas(this.prisma, user, target.komunitasId);
    }

    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: { pointsAwardedAt: true } });
    if (event?.pointsAwardedAt) {
      throw new BadRequestException('Pendaftaran tidak dapat dibatalkan karena poin event sudah dibagikan');
    }

    // UK11: pendaftaran baru tercatat atas keanggotaan ANGGOTA; pendaftaran lama bisa tercatat atas keanggotaan peran lain.
    // Batal dari peran mana pun menghapus keduanya.
    const membershipIds = [dto.membershipId];
    try {
      const resolved = await this.resolveParticipantMembership(dto.membershipId, user);
      if (resolved !== dto.membershipId) membershipIds.push(resolved);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
    }

    const { count } = await this.prisma.eventParticipant.deleteMany({ where: { eventId, membershipId: { in: membershipIds } } });
    if (count === 0) {
      throw new NotFoundException('Anda belum terdaftar di event ini');
    }
  }

  /**
   * Keputusan tim No. 37: pengurus komunitas peserta atau admin global mencentang/mencabut status
   * "memenuhi syarat" peserta. Tidak bisa diubah setelah poin event dibagikan.
   */
  async setParticipantQualification(eventId: string, participantId: string, qualified: boolean, user: AuthUser) {
    const participant = await this.prisma.eventParticipant.findFirst({
      where: { id: participantId, eventId },
      include: {
        event: { select: { id: true, pointsAwardedAt: true, cancelledAt: true, startsAt: true } },
        membership: { select: { komunitasId: true } }
      }
    });
    if (!participant) {
      throw new NotFoundException('Peserta event tidak ditemukan');
    }
    if (participant.event.pointsAwardedAt) {
      throw new BadRequestException('Status peserta tidak dapat diubah karena poin event sudah dibagikan');
    }
    if (participant.event.cancelledAt) {
      throw new BadRequestException('Event ini dibatalkan; kehadiran tidak dapat ditandai');
    }

    const isAdmin = !!user.globalRole;
    // Butir 8: Admin Wilayah hanya boleh menandai peserta dari komunitas sewilayahnya.
    if (isAdmin) await assertAdminRegionForKomunitas(this.prisma, user, participant.membership.komunitasId);
    const isPengurusOfMember = user.memberships.some((m) => m.komunitasId === participant.membership.komunitasId && m.role === 'PENGURUS');
    if (!isAdmin && !isPengurusOfMember) {
      throw new ForbiddenException('Hanya petugas komunitas peserta atau admin yang dapat menandai pemenuhan syarat');
    }
    // Keputusan pemilik 17 Des (10a, L7): kehadiran hanya bisa dicentang setelah event dimulai.
    if (qualified && participant.event.startsAt.getTime() > Date.now()) {
      throw new BadRequestException(MSG_EVENT_BELUM_MULAI);
    }

    return this.prisma.$transaction(async (tx) => {
      const row = await tx.eventParticipant.update({
        where: { id: participant.id },
        data: {
          qualifiedAt: qualified ? new Date() : null,
          qualifiedById: qualified ? user.id : null
        }
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'EVENT_PARTICIPANT_QUALIFICATION_SET',
          entityType: 'EventParticipant',
          entityId: participant.id,
          komunitasId: participant.membership.komunitasId,
          diff: {
            eventId,
            membershipId: participant.membershipId,
            qualified: { from: participant.qualifiedAt !== null, to: qualified }
          }
        }
      });
      return row;
    });
  }

  /**
   * Batalkan event (event tetap tersimpan, status DIBATALKAN, alasan wajib). Siapa boleh: sama dengan mengubah event menurut lingkupnya
   * (global: Admin non-wilayah; komunitas: Pengurus komunitas itu atau Admin sewilayah). Tidak bisa bila sudah dibatalkan (409) atau poin
   * sudah dibagikan (400). Pendaftar diberi tahu setelah commit.
   */
  async cancel(id: string, reason: string, user: AuthUser) {
    const event = await this.prisma.event.findUnique({ where: { id }, include: { participants: { select: { membershipId: true } } } });
    if (!event) throw new NotFoundException('Event tidak ditemukan');
    await this.assertCanManage(event.komunitasId, user.id, user, event);
    const gate = await this.adminGate(user, event, reason);
    if (event.pointsAwardedAt) throw new BadRequestException('Event tidak dapat dibatalkan karena poin event sudah dibagikan');
    // Keputusan pemilik 7 Des 2026: pembatalan fleksibel (kapan saja, termasuk mendadak di hari H) sampai event selesai.
    if (!event.cancelledAt && this.eventStatus(event) === 'SELESAI') {
      throw new BadRequestException('Event yang sudah selesai tidak dapat dibatalkan');
    }
    const at = new Date();
    const cancelReason = reason.trim();
    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.event.updateMany({
        where: { id, cancelledAt: null },
        data: { cancelledAt: at, cancelReason, cancelledById: user.id }
      });
      if (claimed.count === 0) return null;
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'EVENT_CANCELLED',
          entityType: 'Event',
          entityId: id,
          komunitasId: event.komunitasId,
          diff: {
            title: event.title,
            reason: cancelReason,
            participantCount: event.participants.length,
            ...(gate.admin ? { byAdmin: true } : {})
          }
        }
      });
      return claimed;
    });
    if (!result) throw new ConflictException('Event ini sudah dibatalkan');
    if (gate.notify && event.komunitasId) {
      await notifyPengurusAdminChange(this.prisma, user, event.komunitasId, `event ${event.title} (dibatalkan)`, cancelReason, {
        action: 'EVENT_CANCELLED',
        eventId: id
      });
    }
    for (const p of event.participants) {
      await this.notifyMember(p.membershipId, 'Event dibatalkan', `Event "${event.title}" dibatalkan. Alasan: ${cancelReason}`, id);
    }
    return { id, status: 'DIBATALKAN' as const, cancelledAt: at, cancelReason, notifiedCount: event.participants.length };
  }

  /**
   * Bagikan poin ke peserta yang dicentang hadir, sekali per event. Admin: seperti sebelumnya. Pengurus (keputusan pemilik 12 Des No. 2):
   * hanya event komunitasnya yang dibuat Pengurus (atau event lama tanpa pembuat); event buatan Admin dibagikan Admin.
   */
  /** Izin membagikan poin (juga dipakai pratinjau). Event global: hanya Super Admin (A4-D2). */
  private async assertCanAward(event: { komunitasId: string | null; createdById: string | null }, actorId?: string, user?: AuthUser) {
    if (user && !user.globalRole) {
      if (!event.komunitasId) throw new ForbiddenException('Poin event global hanya dapat dibagikan Admin');
      if (!user.memberships.some((m) => m.komunitasId === event.komunitasId && m.role === 'PENGURUS')) {
        throw new ForbiddenException('Hanya Pengurus komunitas ini atau Admin yang dapat membagikan poin event');
      }
      if (event.createdById && (await this.adminCreatorIds([event.createdById])).has(event.createdById)) {
        throw new ForbiddenException('Event ini dibuat Admin, jadi poinnya dibagikan oleh Admin');
      }
    } else {
      // Event global: hanya Super Admin. Event komunitas: Admin yang berwenang atas wilayah komunitas itu.
      await this.assertCanManage(event.komunitasId, actorId);
    }
  }

  /** Admin A4: pratinjau pembagian poin (penerima = peserta yang dicentang hadir, total poin) tanpa mengubah apa pun. */
  async awardPreview(eventId: string, user: AuthUser) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { participants: { select: { qualifiedAt: true } } }
    });
    if (!event) throw new NotFoundException('Event tidak ditemukan');
    await this.assertCanAward(event, user.id, user);
    const penerima = event.participants.filter((p) => p.qualifiedAt !== null).length;
    return {
      penerima,
      totalPoin: penerima * event.pointsReward,
      pointsPerParticipant: event.pointsReward,
      pesertaTerdaftar: event.participants.length,
      sudahDibagikan: event.pointsAwardedAt !== null,
      pointsAwardedAt: event.pointsAwardedAt,
      dibatalkan: event.cancelledAt !== null
    };
  }

  async awardPoints(eventId: string, actorId?: string, user?: AuthUser, rawReason?: string | null) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { participants: true }
    });
    if (!event) {
      throw new NotFoundException('Event tidak ditemukan');
    }
    await this.assertCanAward(event, actorId, user);
    const gate = await this.adminGate(user, event, rawReason);
    if (event.cancelledAt) throw new BadRequestException('Event ini dibatalkan; poin tidak dapat dibagikan');
    // Keputusan pemilik 17 Des (10a, L7): poin hanya dibagikan setelah event dimulai.
    if (event.startsAt.getTime() > Date.now()) throw new BadRequestException(MSG_EVENT_BELUM_MULAI);

    // Keputusan tim No. 37: poin event hanya diberikan kepada peserta yang dicentang memenuhi syarat.
    const qualifiedParticipants = event.participants.filter((p) => p.qualifiedAt !== null);
    if (qualifiedParticipants.length === 0) {
      throw new BadRequestException(
        'Belum ada peserta yang ditandai memenuhi syarat. Centang minimal satu peserta yang memenuhi syarat terlebih dahulu.'
      );
    }

    // Keputusan tim No. 13: poin event hanya boleh dibagikan sekali (klaim atomik mencegah klik ganda dan balapan).
    const awardedAt = new Date();
    const claimed = await this.prisma.$transaction(async (tx) => {
      const result = await tx.event.updateMany({
        where: { id: eventId, pointsAwardedAt: null },
        data: { pointsAwardedAt: awardedAt }
      });
      if (result.count === 1) {
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'EVENT_POINTS_AWARDED',
            entityType: 'Event',
            entityId: eventId,
            komunitasId: event.komunitasId,
            diff: {
              participantCount: qualifiedParticipants.length,
              pointsPerParticipant: event.pointsReward,
              totalPoints: qualifiedParticipants.length * event.pointsReward,
              ...(gate.reason ? { reason: gate.reason } : {}),
              ...(gate.admin ? { byAdmin: true } : {})
            }
          }
        });
      }
      return result;
    });
    if (claimed.count === 0) {
      throw new ConflictException('Poin untuk event ini sudah pernah dibagikan');
    }

    for (const participant of qualifiedParticipants) {
      this.eventEmitter.emit('points.earn', {
        membershipId: participant.membershipId,
        points: event.pointsReward,
        description: `Event: ${event.title}`,
        transactionId: null
      });
    }
    for (const participant of qualifiedParticipants) {
      await this.notifyMember(
        participant.membershipId,
        'Poin event diterima',
        `+${event.pointsReward.toLocaleString('id-ID')} poin dari event "${event.title}".`,
        event.id
      );
    }

    if (gate.notify && user && event.komunitasId) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        event.komunitasId,
        `pembagian poin event ${event.title} (${qualifiedParticipants.length} peserta)`,
        gate.reason ?? '',
        { action: 'EVENT_POINTS_AWARDED', eventId }
      );
    }
    return { awardedCount: qualifiedParticipants.length, pointsPerParticipant: event.pointsReward, pointsAwardedAt: awardedAt };
  }

  /** Admin A4-D7: ekspor peserta event (csv|xlsx|pdf, maks. 10.000 baris). Akses = akses daftar peserta (`findOne`). */
  async exportParticipants(id: string, user: AuthUser, format: ExportFormat): Promise<ExportFileResult> {
    const event = await this.findOne(id, user);
    const participants = event.participants as {
      registeredAt: Date;
      qualifiedAt: Date | null;
      membership: { memberCode: string | null; komunitas: { name: string }; user: { name: string } };
    }[];
    const { rows, truncated } = limitRows(participants, EXPORT_MAX_ROWS);
    const day = new Date().toISOString().slice(0, 10);
    const subtitle = [event.title, `Dibuat ${day}`];
    if (truncated) subtitle.push(`Dibatasi ${EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`);
    const buffer = await renderExport(format, {
      title: 'Peserta Event',
      subtitle,
      kpis: [
        { label: 'Peserta', value: String(rows.length) },
        { label: 'Hadir', value: String(rows.filter((r) => r.qualifiedAt).length) }
      ],
      columns: [
        { key: 'nama', header: 'Nama', width: 28 },
        { key: 'kode', header: 'Kode anggota', width: 16 },
        { key: 'komunitas', header: 'Komunitas', width: 26 },
        { key: 'daftar', header: 'Tanggal daftar', width: 18 },
        { key: 'hadir', header: 'Hadir', width: 10 }
      ],
      rows: rows.map((r) => ({
        nama: r.membership.user.name,
        kode: r.membership.memberCode ?? '',
        komunitas: r.membership.komunitas.name,
        daftar: r.registeredAt.toISOString().slice(0, 10),
        hadir: r.qualifiedAt ? 'Ya' : 'Belum'
      }))
    });
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: 'EVENT_PARTICIPANTS_EXPORTED',
        entityType: 'Event',
        entityId: id,
        komunitasId: event.komunitasId,
        diff: { format, count: rows.length, truncated } as never
      }
    });
    return {
      buffer,
      filename: exportFilename(`peserta-${event.title}`, day, null, format),
      contentType: EXPORT_MIME[format],
      count: rows.length,
      truncated
    };
  }
}
