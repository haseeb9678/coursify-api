import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { WebSocketGateway, type OnGatewayInit } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import type { Namespace, Socket } from 'socket.io';
import { PrismaService } from '../../database/prisma.service.js';

type Ticket = { sub: string; sid: string; until: number };
type Identity = Ticket & { role: string };
type Signal = {
  event: 'new' | 'read' | 'preferences' | 'approvals';
  user?: string;
  role?: string;
  id?: string;
  type?: string;
};
const attempts = new Map<string, { count: number; end: number }>();

@WebSocketGateway({
  namespace: '/notifications',
  transports: ['websocket'],
  maxHttpBufferSize: 4096,
  allowRequest: (req, done) => {
    if (!req.headers.origin || req.headers.origin !== process.env.FRONTEND_URL)
      return done(null, false);
    const ip = req.socket.remoteAddress ?? '';
    const now = Date.now();
    let entry = attempts.get(ip);
    if (!entry || entry.end <= now) {
      for (const [key, value] of attempts)
        if (value.end <= now) attempts.delete(key);
      entry = { count: 0, end: now + 60000 };
      attempts.set(ip, entry);
    }
    done(null, ++entry.count <= 240);
  },
})
export class NotificationGateway implements OnGatewayInit, OnModuleDestroy {
  private readonly log = new Logger(NotificationGateway.name);
  private listener?: Client;
  private retry?: NodeJS.Timeout;
  private closed = false;
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly db: PrismaService,
  ) {}
  private async identity(ticket: Ticket) {
    if (!Number.isFinite(ticket.until) || ticket.until <= Date.now())
      throw Error('Expired');
    const session = await this.db.refreshSession.findFirst({
      where: {
        id: ticket.sid,
        userId: ticket.sub,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { status: 'ACTIVE' },
      },
      select: { user: { select: { role: true } } },
    });
    if (!session) throw Error('Session unavailable');
    return { ...ticket, role: session.user.role };
  }
  afterInit(io: Namespace) {
    io.use(async (socket, next) => {
      try {
        const token: unknown = socket.handshake.auth.ticket;
        if (typeof token !== 'string' || token.length > 2048)
          throw Error('Invalid ticket');
        const ticket = await this.jwt.verifyAsync<Ticket>(token, {
          audience: 'notification-socket',
          algorithms: ['HS256'],
          secret: this.config.getOrThrow<string>('jwt.accessSecret'),
        });
        socket.data.identity = await this.identity(ticket);
        next();
      } catch {
        next(new Error('Authentication required'));
      }
    });
    io.on('connection', (socket: Socket) => {
      const who = socket.data.identity as Identity;
      void socket.join('user:' + who.sub + ':' + who.role);
      if (who.role === 'ADMIN') void socket.join('approval-admins');
      const expiry = setTimeout(
        () => socket.disconnect(true),
        Math.max(1, who.until - Date.now()),
      );
      const check = setInterval(() => {
        void this.identity(who)
          .then((current) => {
            if (current.role !== who.role) socket.disconnect(true);
          })
          .catch(() => socket.disconnect(true));
      }, 60000);
      socket.onAny(() => socket.disconnect(true));
      socket.once('disconnect', () => {
        clearTimeout(expiry);
        clearInterval(check);
      });
    });
    void this.listen(io);
  }
  private async deliver(io: Namespace, signal: Signal) {
    const approval = signal.event === 'approvals';
    if (
      !approval &&
      (!signal.user ||
        !signal.role ||
        !['new', 'read', 'preferences'].includes(signal.event))
    )
      return;
    const room = approval
      ? 'approval-admins'
      : 'user:' + signal.user + ':' + signal.role;
    const sockets = await io.in(room).fetchSockets();
    if (!sockets.length) return;
    const sessions = await this.db.refreshSession.findMany({
      where: {
        id: {
          in: [
            ...new Set(
              sockets.map((socket) => (socket.data.identity as Identity).sid),
            ),
          ],
        },
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { status: 'ACTIVE' },
      },
      select: { id: true, userId: true, user: { select: { role: true } } },
    });
    const allowed = new Map(sessions.map((session) => [session.id, session]));
    for (const socket of sockets) {
      const who = socket.data.identity as Identity;
      const session = allowed.get(who.sid);
      if (
        !session ||
        session.userId !== who.sub ||
        session.user.role !== who.role ||
        who.until <= Date.now()
      ) {
        socket.disconnect(true);
        continue;
      }
      if (approval) socket.emit('approvals:changed');
      else
        socket.emit(
          'inbox:' + signal.event,
          signal.id
            ? { id: signal.id, ...(signal.type ? { type: signal.type } : {}) }
            : {},
        );
    }
  }
  private async listen(io: Namespace) {
    if (this.closed) return;
    const client = new Client({
      connectionString:
        process.env.NOTIFICATION_LISTEN_URL ||
        process.env.DIRECT_URL ||
        this.config.getOrThrow<string>('database.url'),
      connectionTimeoutMillis: 8000,
    });
    this.listener = client;
    let failed = false;
    const recover = (error?: Error & { code?: string }) => {
      if (failed || this.closed) return;
      failed = true;
      this.log.warn(
        `PostgreSQL notification listener unavailable${error?.code ? ` (${error.code})` : ''}. ` +
          'Use NOTIFICATION_LISTEN_URL or DIRECT_URL for a direct/session-pooled connection; retrying in five seconds.',
      );
      void client.end().catch(() => undefined);
      this.retry = setTimeout(() => void this.listen(io), 5000);
    };
    client.on('error', recover);
    client.on('end', recover);
    client.on('notification', (msg) => {
      if (!msg.payload) return;
      try {
        const signal = JSON.parse(msg.payload) as Signal;
        void this.deliver(io, signal).catch(() =>
          this.log.warn('Could not deliver notification signal'),
        );
      } catch {
        this.log.warn('Ignored malformed inbox signal');
      }
    });
    try {
      await client.connect();
      await client.query('LISTEN coursify_inbox');
      this.log.log('Listening for committed notification changes.');
      io.emit('inbox:sync');
    } catch (error) {
      recover(error instanceof Error ? error : undefined);
    }
  }
  async onModuleDestroy() {
    this.closed = true;
    clearTimeout(this.retry);
    await this.listener?.end().catch(() => undefined);
  }
}
