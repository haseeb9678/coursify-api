import type { PrismaService } from '../../database/prisma.service.js';
import { BadRequestException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type.js';
import { NotificationService } from './notification.service.js';

describe('NotificationService counts', () => {
  const user = {
    userId: 'student-id',
    role: 'STUDENT',
  } as AuthenticatedUser;

  it('aggregates total, unread, and read counts in one grouped query', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { readAt: null, _count: { _all: 2 } },
      { readAt: new Date(), _count: { _all: 3 } },
    ]);
    const db = {
      notification: { groupBy },
    } as unknown as PrismaService;
    const service = new NotificationService(db);

    await expect(service.counts(user)).resolves.toEqual({
      total: 5,
      unread: 2,
      read: 3,
    });
    expect(groupBy).toHaveBeenCalledWith({
      by: ['readAt'],
      where: { recipientId: user.userId, audience: user.role },
      _count: { _all: true },
    });
  });

  it('returns zero counts when the user has no notifications', async () => {
    const groupBy = vi.fn().mockResolvedValue([]);
    const service = new NotificationService({
      notification: { groupBy },
    } as unknown as PrismaService);

    await expect(service.counts(user)).resolves.toEqual({
      total: 0,
      unread: 0,
      read: 0,
    });
  });

  it('updates only the supplied preference and signals connected clients', async () => {
    const update = vi.fn().mockResolvedValue({
      notificationPopups: true,
      notificationSounds: true,
    });
    const executeRaw = vi.fn();
    const tx = {
      user: { update },
      $executeRaw: executeRaw,
    };
    const db = {
      $transaction: (callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
    } as unknown as PrismaService;
    const service = new NotificationService(db);

    await expect(
      service.updatePreferences(user, { notificationSounds: true }),
    ).resolves.toEqual({
      notificationPopups: true,
      notificationSounds: true,
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: user.userId },
      data: { notificationSounds: true },
      select: { notificationPopups: true, notificationSounds: true },
    });
    expect(executeRaw).toHaveBeenCalledOnce();
  });

  it('rejects an empty preference update', () => {
    const service = new NotificationService({} as PrismaService);

    expect(() => service.updatePreferences(user, {})).toThrow(
      BadRequestException,
    );
  });
});
