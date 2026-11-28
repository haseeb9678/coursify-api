// Run against a disposable migrated loopback database and its local Nest API.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { JwtService } = require('@nestjs/jwt');
const { io } = require('../../client/node_modules/socket.io-client');
const dbUrl = process.env.NOTIFICATION_TEST_DATABASE_URL;
const origin = process.env.FRONTEND_URL;
const api = process.env.NOTIFICATION_TEST_API;
if (
  !dbUrl ||
  !/^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+\/coursify_commerce_test$/.test(
    dbUrl,
  ) ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(api)
)
  throw Error('Disposable local fixture required');
const db = new Client({ connectionString: dbUrl });
const sockets = [];
async function user(role) {
  const id = randomUUID(),
    sid = randomUUID();
  await db.query(
    'INSERT INTO users (id,name,email,"passwordHash",role,"updatedAt") VALUES ($1,$2,$3,$4,$5,now())',
    [id, role, id + '@fixture.invalid', 'unused', role],
  );
  await db.query(
    'INSERT INTO refresh_sessions (id,"userId","refreshTokenHash","expiresAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 hour\',now())',
    [sid, id, 'fixture'],
  );
  const token = new JwtService().sign(
    { sub: id, sid, jti: randomUUID(), type: 'access' },
    { secret: process.env.JWT_ACCESS_SECRET, expiresIn: 900 },
  );
  return { id, cookie: 'access_token=' + token };
}
const request = (u, path, method = 'GET', body) =>
  fetch(api + '/notifications' + path, {
    method,
    headers: {
      origin,
      cookie: u?.cookie ?? '',
      'content-type': 'application/json',
    },
    body: body && JSON.stringify(body),
  });
async function json(u, path, method, body) {
  const res = await request(u, path, method, body);
  assert.ok(
    res.ok,
    method +
      ' ' +
      path +
      ' ' +
      res.status +
      ' ' +
      (res.ok ? '' : await res.text()),
  );
  return res.json();
}
function connect(auth, host = origin) {
  const socket = io(api + '/notifications', {
    auth,
    autoConnect: false,
    reconnection: false,
    forceNew: true,
    transports: ['websocket'],
    extraHeaders: { origin: host },
  });
  sockets.push(socket);
  return socket;
}
function wait(socket, event, ms = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('Timed out waiting for ' + event)),
      ms,
    );
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}
async function main() {
  await db.connect();
  const admin = await user('ADMIN'),
    teacher = await user('INSTRUCTOR'),
    student = await user('STUDENT');
  const category = randomUUID(),
    course = randomUUID();
  await db.query(
    'INSERT INTO categories (id,name,slug,description,"iconName","iconColor","iconBackground","updatedAt") VALUES ($1,$2,$2,$2,$3,$4,$5,now())',
    [category, category, 'Code2', '#2563EB', '#DBEAFE'],
  );
  await db.query(
    'INSERT INTO courses (id,title,slug,"categoryId","instructorId","createdById","updatedAt") VALUES ($1,$2,$2,$3,$4,$4,now())',
    [course, course, category, teacher.id],
  );
  assert.equal((await request(null, '')).status, 401);
  for (const [auth, host] of [
    [{ ticket: 'invalid' }, origin],
    [await json(admin, '/connection', 'POST'), 'https://invalid.example'],
  ]) {
    const denied = connect(auth, host);
    const rejected = wait(denied, 'connect_error');
    denied.connect();
    await rejected;
    denied.disconnect();
  }
  const live = connect(await json(admin, '/connection', 'POST'));
  const connected = wait(live, 'connect');
  live.connect();
  await connected;
  const second = connect(await json(admin,'/connection','POST'));
  const joined = wait(second,'connect');
  second.connect();
  await joined;
  const instructorSocket = connect(await json(teacher, '/connection', 'POST'));
  const instructorConnected = wait(instructorSocket, 'connect');
  instructorSocket.connect();
  await instructorConnected;
  const transition = (status) =>
    db.query('UPDATE courses SET status=$2 WHERE id=$1', [course, status]);
  await db.query('BEGIN');
  await transition('PENDING_REVIEW');
  await db.query('ROLLBACK');
  assert.equal((await json(admin, '/unread-count')).total, 0);
  const delivered = wait(live, 'inbox:new');
  const badgeUpdate=wait(second,'approvals:changed');
  await transition('PENDING_REVIEW');
  const noticeEvent = await delivered;
  assert.equal(noticeEvent.type, 'COURSE_SUBMITTED');
  const notice = noticeEvent.id;
  await badgeUpdate;
  assert.equal((await json(admin, '/' + notice)).type, 'COURSE_SUBMITTED');
  assert.equal((await request(student, '/' + notice)).status, 404);
  assert.equal(
    (await request(student, '/' + notice + '/read', 'PATCH')).status,
    404,
  );
  const synced=wait(second,'inbox:read');
  await json(admin, '/' + notice + '/read', 'PATCH');
  await synced;
  second.disconnect();
  assert.equal((await json(admin, '/unread-count')).unread, 0);
  const rejectionEvent = wait(instructorSocket, 'inbox:new');
  await transition('REJECTED');
  assert.equal((await rejectionEvent).type, 'COURSE_REJECTED');
  await transition('PENDING_REVIEW');
  const approvalEvent = wait(instructorSocket, 'inbox:new');
  await transition('APPROVED');
  assert.equal((await approvalEvent).type, 'COURSE_APPROVED');
  assert.equal((await json(admin, '/unread-count')).total, 2);
  assert.deepEqual(await json(teacher, '/unread-count'), {
    total: 2,
    unread: 2,
    read: 0,
  });
  assert.equal((await json(teacher, '?type=COURSE_REJECTED')).meta.total, 1);
  assert.equal((await json(teacher, '?type=COURSE_APPROVED')).meta.total, 1);
  await json(student, '/preferences', 'PATCH', { notificationPopups: false });
  assert.equal((await json(student, '/preferences')).notificationPopups, false);
  const enrollment = randomUUID();
  await db.query(
    'INSERT INTO enrollments (id,"userId","courseId",source,"updatedAt") VALUES ($1,$2,$3,\'FREE\',now())',
    [enrollment, student.id, course],
  );
  await db.query("UPDATE enrollments SET status='COMPLETED' WHERE id=$1", [
    enrollment,
  ]);
  await db.query("UPDATE enrollments SET status='COMPLETED' WHERE id=$1", [
    enrollment,
  ]);
  assert.deepEqual(await json(student, '/unread-count'), {
    total: 2,
    unread: 2,
    read: 0,
  });
  await json(student, '/read-all', 'PATCH');
  assert.equal((await json(student, '?state=unread')).meta.total, 0);
  const order = randomUUID(),
    payment = randomUUID(),
    refund = randomUUID();
  await db.query(
    `INSERT INTO orders (id,"orderNumber","userId","courseId","courseTitleSnapshot",currency,"subtotalMinorUnits","discountMinorUnits","totalMinorUnits","expiresAt","updatedAt") VALUES ($1,$2,$3,$4,'Fixture','USD',100,0,100,now(),now())`,
    [order, order, student.id, course],
  );
  await db.query(
    `INSERT INTO payments (id,"orderId","amountMinorUnits",currency,"idempotencyKey","checkoutOrigin","expiresAt","updatedAt") VALUES ($1,$2,100,'USD',$3,$4,now(),now())`,
    [payment, order, payment, origin],
  );
  await db.query(
    `UPDATE orders SET "successfulPaymentId"=$1,status='PAID' WHERE id=$2`,
    [payment, order],
  );
  await db.query(
    `INSERT INTO refunds (id,"paymentId","stripeRefundId","amountMinorUnits",currency,status,"createdAt","updatedAt") VALUES ($1,$2,$3,100,'USD','SUCCEEDED',now(),now())`,
    [refund, payment, refund],
  );
  await db.query("UPDATE refunds SET status='SUCCEEDED' WHERE id=$1", [refund]);
  assert.equal((await json(student, '?type=PAYMENT_RECEIVED')).meta.total, 1);
  assert.equal((await json(student, '?type=REFUND_CONFIRMED')).meta.total, 1);
  const countUrl = api + '/admin/courses/approvals/count';
  assert.deepEqual(
    await (await fetch(countUrl, { headers: { cookie: admin.cookie } })).json(),
    { pendingReviews: 0 },
  );
  assert.equal(
    (await fetch(countUrl, { headers: { cookie: student.cookie } })).status,
    403,
  );
  const disconnected = wait(live, 'disconnect');
  live.emit('join', 'approval-admins');
  await disconnected;
  instructorSocket.disconnect();
  console.log(
    'Passed notification commit/rollback, role isolation, reconnectable history, duplicate transitions, read state, settings, authorized socket, denied origins and forbidden subscriptions.',
  );
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    sockets.forEach((s) => s.disconnect());
    await db.end();
  });
