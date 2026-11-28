import {
  Body,
  Controller,
  Get,
  Header,
  Patch,
  Post,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
  ForbiddenException,
  Injectable,
  HttpException,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../database/prisma.service.js';
import { JwtService } from '@nestjs/jwt';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type.js';
import {
  InboxFilter,
  NotificationService,
  PopupPreference,
} from './notification.service.js';

type PrivateRequest = Request & { user: AuthenticatedUser };
@Injectable()
export class InboxGuard extends AuthGuard('jwt') {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();
  constructor(private readonly config: ConfigService) {
    super();
  }
  override async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<PrivateRequest>();
    if (
      req.method !== 'GET' &&
      req.headers.origin !== this.config.getOrThrow<string>('app.frontendUrl')
    )
      throw new ForbiddenException('Invalid origin');
    await super.canActivate(ctx);
    const now = Date.now();
    let window = this.windows.get(req.user.userId);
    if (!window || now - window.start >= 60000) {
      for (const [key, entry] of this.windows)
        if (now - entry.start >= 60000) this.windows.delete(key);
      window = { start: now, count: 0 };
      this.windows.set(req.user.userId, window);
    }
    if (++window.count > 180) throw new HttpException('Too many requests', 429);
    ctx
      .switchToHttp()
      .getResponse()
      .setHeader('Cache-Control', 'private, no-store');
    return true;
  }
}
@Controller('admin/courses/approvals')
@UseGuards(InboxGuard)
export class ApprovalCountController {
  constructor(private readonly db: PrismaService) {}
  @Get('count') async count(@Req() r: PrivateRequest) {
    if (r.user.role !== 'ADMIN') throw new ForbiddenException();
    return {
      pendingReviews: await this.db.course.count({
        where: { status: 'PENDING_REVIEW' },
      }),
    };
  }
}

@Controller('notifications')
@UseGuards(InboxGuard)
export class NotificationController {
  constructor(
    private readonly inbox: NotificationService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}
  @Get() list(@Req() r: PrivateRequest, @Query() f: InboxFilter) {
    return this.inbox.list(r.user, f);
  }
  @Get('unread-count') counts(@Req() r: PrivateRequest) {
    return this.inbox.counts(r.user);
  }
  @Get('preferences') preferences(@Req() r: PrivateRequest) {
    return this.inbox.preferences(r.user);
  }
  @Patch('preferences') change(
    @Req() r: PrivateRequest,
    @Body() body: PopupPreference,
  ) {
    return this.inbox.updatePreferences(r.user, body);
  }
  @Patch('read-all') readAll(@Req() r: PrivateRequest) {
    return this.inbox.read(r.user);
  }
  @Patch(':id/read') read(
    @Req() r: PrivateRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.inbox.read(r.user, id);
  }
  @Get(':id') detail(
    @Req() r: PrivateRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.inbox.detail(r.user, id);
  }
  @Post('connection') @Header('Cache-Control', 'no-store') async ticket(
    @Req() r: PrivateRequest,
  ) {
    const expires = r.user.accessExpiresAt!;
    const ticket = await this.jwt.signAsync(
      { sub: r.user.userId, sid: r.user.sessionId, until: expires },
      {
        algorithm: 'HS256',
        audience: 'notification-socket',
        expiresIn: 30,
        secret: this.config.getOrThrow<string>('jwt.accessSecret'),
      },
    );
    return { ticket };
  }
}
