# Dashboard notifications and media views

## Deployment

1. Use the same PostgreSQL database for the API and all notification gateways. From `server`, run `npm ci`, `npm run prisma:migrate:deploy`, `npm run prisma:generate`, and `npm run build`. Apply the migration before deploying the generated Prisma client. It adds a table, a user preference, indexes, and triggers. It does not backfill historical events.
2. Run `npm run start:prod` with the existing database, JWT, and frontend-origin environment variables. For live delivery, run at least one Nest process on a host with persistent connections. Configure the reverse proxy to support WebSocket upgrades at `/socket.io/` and an idle timeout longer than the Socket.IO heartbeat. The namespace is `/notifications`.
3. Set `FRONTEND_URL` to the exact browser origin including scheme and port. Each gateway needs a session-affine PostgreSQL connection for `LISTEN`. The gateway uses `NOTIFICATION_LISTEN_URL`, then `DIRECT_URL`, then `DATABASE_URL`; configure one of the first two when `DATABASE_URL` uses transaction pooling. Supply credentials through the host's secret manager.
4. From `client`, install dependencies and build with `NEXT_PUBLIC_NOTIFICATION_SOCKET_URL` set to the public HTTPS gateway origin. Keep the existing `GRAPHQL_URL` configured for the Next server. During local development the socket falls back to `NEXT_PUBLIC_GRAPHQL_URL` when available. The same-origin Next API forwards only the access cookie to Nest. The browser never needs a database credential.
5. For an HTTP-only API deployment, set `NOTIFICATION_SOCKET_DISABLED=true` in the process environment before startup. A separate persistent deployment of the same server may run the gateway with this flag unset, the same database, JWT secret, and allowed origin. The client can stay on Vercel. Production host settings and TLS need verification on the actual deployment.

## Persistence and delivery

The inbox schema and triggers are in `prisma/migrations/20261128150000_notification_inbox/migration.sql`. The following migrations add rejection feedback and include the event type in live socket payloads. Every inbox row belongs to one user and one role. It stores an event type, plain-text title and message, application route, creation and read timestamps, and a deduplication key unique per recipient. The existing user table stores `notificationPopups`, which defaults to true.

PostgreSQL triggers write inbox rows inside the course, enrollment, order, or refund transaction. Submission and resubmission notify active admins. Approval and rejection notify the course owner. Enrollment and completion notify the student and instructor. The commerce workflow's verified successful-payment association and confirmed refund transitions notify the purchasing student. The application has no instructor application review workflow to subscribe to.

A rollback removes both the row and its pending signal. Repeated lifecycle writes compare old and new states. Payment, refund, and enrollment keys use their persisted entity identifiers. Course decision and submission keys include the transaction identifier to distinguish a later resubmission. Each gateway listens on the same PostgreSQL channel and delivers to its own authenticated sockets. Disconnected clients recover persisted state through HTTP. There is no historical toast replay.

## HTTP API

All endpoints use the existing access-cookie JWT strategy, which verifies the session, expiry, and account status. Mutations also require the configured frontend origin. Recipient and role come from authentication. User-scoped requests are rate limited. Responses are private and uncached.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/notifications` | Items and pagination metadata. Supports page, limit, state, type, search, from and to. Newest first. |
| GET | `/notifications/unread-count` | Total, unread and read counts |
| GET | `/notifications/:uuid` | One authorized notification |
| PATCH | `/notifications/:uuid/read` | Mark as read |
| PATCH | `/notifications/read-all` | Mark the current recipient’s unread items as read |
| GET / PATCH | `/notifications/preferences` | Read or update the boolean `notificationPopups` |
| POST | `/notifications/connection` | Issue a 30-second audience-restricted socket handshake ticket |
| GET | `/admin/courses/approvals/count` | Admin-only count of courses in `PENDING_REVIEW` |

## Socket events

The client sends the handshake ticket only in Socket.IO's authentication payload. The gateway checks the browser origin, signature, audience, original access expiry, active session and current role, and assigns rooms. Client event submissions disconnect the socket. A session check runs before private delivery and periodically on idle connections.

| Event | Payload | Client action |
| --- | --- | --- |
| `inbox:new` | `{ id, type }` | Refresh inbox counts and role-specific course data. A focused tab may fetch the authorized item and preference for a toast. |
| `inbox:read`, `inbox:preferences` | `{}` | Refresh user-scoped data in every connected tab |
| `approvals:changed` | No payload | Revalidate the existing admin approval queries |
| `inbox:sync` | No payload | Reconcile after the database listener reconnects |

The shared dashboard layout mounts one socket per signed-in tab, with reconnect backoff and cleanup on account change. TanStack Query keys include the current user for inbox data. The bell, full feed, settings, and read actions share those queries. Inbox data revalidates every ten seconds; approval and course data revalidate every fifteen seconds and refresh immediately on live events. The existing Sonner toaster shows live notifications only when enabled. The new preference only controls inbox popups.

## Media library

Admin and instructor screens retain their own authorized query, sort, filter, preview, and deletion handlers. The shared media grid renders the same page and reuses the table action cell and pagination control. The selected item IDs are shared between views. The display preference is stored per user and panel. Images use their existing public thumbnails. Other files use existing content-type detection and icons. The media API does not expose intrinsic dimensions or video duration on library records.

## Implementation files

| Area | Files relative to the indicated project |
| --- | --- |
| Server data | `prisma/schema.prisma`, `prisma/migrations/20261128150000_notification_inbox/migration.sql` |
| Server HTTP and sockets | `src/app.module.ts`, `src/main.ts`, and `src/modules/notifications/{notification.controller,notification.service,notification.gateway,notification.module}.ts` |
| Client media | `components/layouts/admin/shared/AdminTableToolbar.tsx`, `features/storage/{AdminMediaLibrary,MediaGrid}.tsx`, `features/instructor/{InstructorMedia,InstructorUI}.tsx` |
| Client notifications | `features/notifications/{inbox,routes}.ts`, `features/notifications/{InboxTransport,InboxViews,NoticeIcon,ApprovalBadge}.tsx`, `app/api/notifications/[[...parts]]/route.ts` |
| Dashboard integration | `components/layouts/dashboard/{DashboardLayoutClient,DashboardMobileNav,DashboardNotificationButton,DashboardSidebar}.tsx`, `components/layouts/admin/dashboard/{AdminDashboardClient,PendingApprovals}.tsx`, `features/admin/hooks/use-admin-learning.ts` |
| Navigation and settings | `features/admin/data/admin-dashboard.config.ts`, `features/student/data/{student-dashboard.config,student-navigation.data}.ts`, `features/instructor/config.ts`, `features/instructor/InstructorAccount.tsx`, `app/{admin,instructor,student}/notifications/page.tsx`, `app/{admin,student}/settings/page.tsx` |
| Tests and dependencies | `server/test/notifications.integration.cjs`, `client/tests/notification-routes.test.mjs`, and both projects’ `package.json` and `package-lock.json` |

The server uses Nest's WebSocket integration and Socket.IO adapter. The browser uses socket.io-client. PostgreSQL messaging uses the existing pg dependency. No additional hosted broker is required.

## Integration check

Use a fresh, migrated, disposable loopback database named `coursify_commerce_test` and start a local copy of the built Nest API against it. Set `NOTIFICATION_TEST_DATABASE_URL`, `NOTIFICATION_TEST_API`, `FRONTEND_URL`, and the same fixture-only `JWT_ACCESS_SECRET` used by that server. Install both workspace packages, then run `node test/notifications.integration.cjs` from `server`. The fixture creates accounts, sessions, course, enrollment, and payment records. Native PostgreSQL supports the cross-connection notification delivery this check exercises.
