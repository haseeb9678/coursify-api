import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  IsBoolean,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PrismaService } from '../../database/prisma.service.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { createPaginationMeta } from '../../common/pagination/pagination.utils.js';

export class InboxFilter {
  @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(50) limit = 15;
  @IsOptional() @IsIn(['read', 'unread']) state?: string;
  @IsOptional() @IsString() @MaxLength(40) type?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}
export class PopupPreference {
  @IsOptional() @IsBoolean() notificationPopups?: boolean;
  @IsOptional() @IsBoolean() notificationSounds?: boolean;
}
const fields = {
  id: true,
  type: true,
  title: true,
  message: true,
  actionUrl: true,
  readAt: true,
  createdAt: true,
} as const;
const scope = (u: AuthenticatedUser) => ({
  recipientId: u.userId,
  audience: u.role,
});
@Injectable()
export class NotificationService {
  constructor(private readonly db: PrismaService) {}
  async list(u: AuthenticatedUser, f: InboxFilter) {
    const where: Prisma.NotificationWhereInput = {
      ...scope(u),
      type: f.type,
      readAt:
        f.state === 'read'
          ? { not: null }
          : f.state === 'unread'
            ? null
            : undefined,
      createdAt: {
        gte: f.from ? new Date(f.from) : undefined,
        lte: f.to ? new Date(f.to) : undefined,
      },
      OR: f.search
        ? ['title', 'message'].map((key) => ({
            [key]: { contains: f.search, mode: 'insensitive' },
          }))
        : undefined,
    };
    const [items, total] = await this.db.$transaction([
      this.db.notification.findMany({
        where,
        select: fields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (f.page - 1) * f.limit,
        take: f.limit,
      }),
      this.db.notification.count({ where }),
    ]);
    return { items, meta: createPaginationMeta(f.page, f.limit, total) };
  }
  async counts(u: AuthenticatedUser) {
    const groups = await this.db.notification.groupBy({
      by: ['readAt'],
      where: scope(u),
      _count: { _all: true },
    });
    const total = groups.reduce((sum, group) => sum + group._count._all, 0);
    const unread =
      groups.find((group) => group.readAt === null)?._count._all ?? 0;
    return { total, unread, read: total - unread };
  }
  async detail(u: AuthenticatedUser, id: string) {
    const item = await this.db.notification.findFirst({
      where: { ...scope(u), id },
      select: fields,
    });
    if (!item) throw new NotFoundException('Notification unavailable');
    return item;
  }
  async read(u: AuthenticatedUser, id?: string) {
    return this.db.$transaction(async (tx) => {
      if (
        id &&
        !(await tx.notification.findFirst({
          where: { ...scope(u), id },
          select: { id: true },
        }))
      )
        throw new NotFoundException('Notification unavailable');
      const { count } = await tx.notification.updateMany({
        where: { ...scope(u), ...(id ? { id } : {}), readAt: null },
        data: { readAt: new Date() },
      });
      if (count) await this.signal(tx, u, 'read');
      return { count };
    });
  }
  preferences(u: AuthenticatedUser) {
    return this.db.user.findUniqueOrThrow({
      where: { id: u.userId },
      select: { notificationPopups: true, notificationSounds: true },
    });
  }
  updatePreferences(u: AuthenticatedUser, data: PopupPreference) {
    if (
      data.notificationPopups === undefined &&
      data.notificationSounds === undefined
    )
      throw new BadRequestException('At least one notification preference is required');
    return this.db.$transaction(async (tx) => {
      const result = await tx.user.update({
        where: { id: u.userId },
        data: {
          ...(data.notificationPopups !== undefined
            ? { notificationPopups: data.notificationPopups }
            : {}),
          ...(data.notificationSounds !== undefined
            ? { notificationSounds: data.notificationSounds }
            : {}),
        },
        select: { notificationPopups: true, notificationSounds: true },
      });
      await this.signal(tx, u, 'preferences');
      return result;
    });
  }
  private signal(
    tx: Prisma.TransactionClient,
    u: AuthenticatedUser,
    event: string,
  ) {
    const payload = JSON.stringify({ event, user: u.userId, role: u.role });
    return tx.$executeRaw`SELECT pg_notify('coursify_inbox',${payload})`;
  }
}
