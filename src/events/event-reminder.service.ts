import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** Format "Senin, 8 Desember 2026 pukul 09.00 WIB". */
export function formatWaktuWib(d: Date): string {
  const tanggal = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(d);
  const jam = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(d)
    .replace(':', '.');
  return `${tanggal} pukul ${jam} WIB`;
}

/** Pengingat event untuk Anggota ~24 jam sebelum mulai, sekali per peserta. Mati bila EVENT_REMINDER_ENABLED=false. */
@Injectable()
export class EventReminderService {
  private readonly logger = new Logger(EventReminderService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  static enabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.EVENT_REMINDER_ENABLED !== 'false';
  }

  @Cron('*/15 * * * *')
  async handleCron(): Promise<void> {
    if (!EventReminderService.enabled()) return;
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.sendDueReminders();
      if (n > 0) this.logger.log(`Pengingat event terkirim: ${n}`);
    } catch (err) {
      this.logger.error(`Gagal menjalankan pengingat event: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Mengirim pengingat yang jatuh tempo; mengembalikan jumlah terkirim. `eventIds` membatasi cakupan (dipakai tes). */
  async sendDueReminders(now: Date = new Date(), eventIds?: string[]): Promise<number> {
    const rows = await this.prisma.eventParticipant.findMany({
      where: {
        reminderSentAt: null,
        membership: { status: 'ACTIVE' },
        event: {
          cancelledAt: null,
          startsAt: { gt: now, lte: new Date(now.getTime() + WINDOW_MS) },
          ...(eventIds ? { id: { in: eventIds } } : {})
        }
      },
      select: {
        id: true,
        eventId: true,
        event: { select: { title: true, location: true, startsAt: true } },
        membership: { select: { userId: true } }
      }
    });
    let sent = 0;
    for (const r of rows) {
      // Klaim atomik: hanya satu pemroses yang menang.
      const claim = await this.prisma.eventParticipant.updateMany({
        where: { id: r.id, reminderSentAt: null },
        data: { reminderSentAt: now }
      });
      if (claim.count !== 1) continue;
      const lokasi = r.event.location ? `, di ${r.event.location}` : '';
      const body = `${r.event.title} dimulai ${formatWaktuWib(r.event.startsAt)}${lokasi}.`;
      try {
        await this.notifications.notify(r.membership.userId, 'EVENT', 'Pengingat event', body, { eventId: r.eventId });
        sent++;
      } catch (err) {
        this.logger.error(`Gagal mengirim pengingat event ${r.eventId}: ${(err as Error).message}`);
      }
    }
    return sent;
  }
}
