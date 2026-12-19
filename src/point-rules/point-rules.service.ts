import { ForbiddenException, Injectable } from '@nestjs/common';
import type { PointRules } from '@green-community/types';
import { isSuperAdmin } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import { UpdatePointRulesDto } from './dto/update-point-rules.dto';
import { ulangBilaBentrokUnik } from '../common/retry-unik';

const RULES_ID = 'default';

const toRules = (r: { pointsPerKg: number; keaktifanPoints: number; eventPoints: number; updatedAt: Date }): PointRules => ({
  pointsPerKg: r.pointsPerKg,
  keaktifanPoints: r.keaktifanPoints,
  eventPoints: r.eventPoints,
  updatedAt: r.updatedAt.toISOString()
});

/** Points a deposit earns: a flat rate per kg, regardless of material or price, plus the flat "keaktifan" bonus. */
export const depositPoints = (weightKg: number, rules: Pick<PointRules, 'pointsPerKg' | 'keaktifanPoints'>): number =>
  // Setoran tanpa berat tidak mendapat poin apa pun, termasuk bonus keaktifan (B-3).
  weightKg > 0 ? Math.round(weightKg * rules.pointsPerKg) + rules.keaktifanPoints : 0;

@Injectable()
export class PointRulesService {
  constructor(private readonly prisma: PrismaService) {}

  /** The platform's current rules; the single row is created with the defaults on first read if the seed is missing. */
  async get(): Promise<PointRules> {
    const row = await ulangBilaBentrokUnik(() =>
      this.prisma.pointRule.upsert({ where: { id: RULES_ID }, update: {}, create: { id: RULES_ID } })
    );
    return toRules(row);
  }

  async update(dto: UpdatePointRulesDto, actorId: string): Promise<PointRules> {
    // Keputusan tim No. 23: mengubah aturan poin platform hanya boleh dilakukan oleh Super Admin.
    if (!(await isSuperAdmin(this.prisma, actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengubah aturan poin platform');
    }
    // Admin A3-D10: hanya Super Admin (cek di atas; REGIONAL_ADMIN biasa 403). `reason` opsional hanya masuk audit, tidak disimpan di aturan.
    const reason = dto.reason?.trim() || undefined;
    const before = await this.prisma.pointRule.findUnique({ where: { id: RULES_ID } });
    const data = { pointsPerKg: dto.pointsPerKg, keaktifanPoints: dto.keaktifanPoints, eventPoints: dto.eventPoints, updatedById: actorId };
    const row = await ulangBilaBentrokUnik(() =>
      this.prisma.pointRule.upsert({ where: { id: RULES_ID }, update: data, create: { id: RULES_ID, ...data } })
    );
    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'POINT_RULES_UPDATED',
        entityType: 'PointRule',
        entityId: RULES_ID,
        diff: {
          pointsPerKg: dto.pointsPerKg,
          keaktifanPoints: dto.keaktifanPoints,
          eventPoints: dto.eventPoints,
          ...(before
            ? { sebelum: { pointsPerKg: before.pointsPerKg, keaktifanPoints: before.keaktifanPoints, eventPoints: before.eventPoints } }
            : {}),
          ...(reason ? { reason } : {})
        }
      }
    });
    return toRules(row);
  }
}
