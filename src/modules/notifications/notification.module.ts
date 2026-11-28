import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import {
  ApprovalCountController,
  InboxGuard,
  NotificationController,
} from './notification.controller.js';
import { NotificationService } from './notification.service.js';
import { NotificationGateway } from './notification.gateway.js';
@Module({
  imports: [JwtModule.register({})],
  controllers: [NotificationController, ApprovalCountController],
  providers: [
    InboxGuard,
    NotificationService,
    ...(process.env.NOTIFICATION_SOCKET_DISABLED === 'true'
      ? []
      : [NotificationGateway]),
  ],
})
export class NotificationModule {}
