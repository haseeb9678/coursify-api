BEGIN;
ALTER TABLE users ADD COLUMN "notificationPopups" boolean NOT NULL DEFAULT true;
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "recipientId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audience "UserRole" NOT NULL, type varchar(40) NOT NULL, title varchar(120) NOT NULL,
  message text NOT NULL, "actionUrl" text NOT NULL, "eventKey" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "readAt" timestamp(3),
  CONSTRAINT "notifications_recipientId_eventKey_key" UNIQUE ("recipientId","eventKey")
);
CREATE INDEX "notifications_recipientId_audience_createdAt_id_idx" ON notifications("recipientId",audience,"createdAt",id);
CREATE INDEX "notifications_recipientId_audience_readAt_idx" ON notifications("recipientId",audience,"readAt");

-- Rows and wakeups participate in the business transaction. PostgreSQL delivers NOTIFY after commit.
CREATE FUNCTION coursify_inbox_add(target uuid, audience_role "UserRole", kind text, heading text, body text, path text, event_key text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO notifications ("recipientId",audience,type,title,message,"actionUrl","eventKey")
  SELECT id,role,kind,heading,body,path,event_key FROM users WHERE id=target AND role=audience_role AND status='ACTIVE'
  ON CONFLICT ("recipientId","eventKey") DO NOTHING;
$$;
CREATE FUNCTION coursify_inbox_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('coursify_inbox',json_build_object('event','new','user',NEW."recipientId",'role',NEW.audience,'id',NEW.id)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER inbox_new AFTER INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION coursify_inbox_new();

CREATE FUNCTION coursify_course_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_key text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
  IF NEW.status='PENDING_REVIEW' OR OLD.status='PENDING_REVIEW' THEN
    PERFORM pg_notify('coursify_inbox','{"event":"approvals"}');
  END IF;
  IF NEW.status='PENDING_REVIEW' THEN
    event_key := 'submission:' || NEW.id || ':' || txid_current();
    INSERT INTO notifications ("recipientId",audience,type,title,message,"actionUrl","eventKey")
    SELECT id,role,'COURSE_SUBMITTED','Course awaiting review',NEW.title || ' was submitted for approval.',
      '/admin/course-approvals?courseId=' || NEW.id,event_key FROM users WHERE role='ADMIN' AND status='ACTIVE'
    ON CONFLICT ("recipientId","eventKey") DO NOTHING;
  ELSIF OLD.status='PENDING_REVIEW' AND NEW.status IN ('APPROVED','REJECTED') THEN
    PERFORM coursify_inbox_add(NEW."instructorId",'INSTRUCTOR','COURSE_' || NEW.status::text,
      CASE WHEN NEW.status='APPROVED' THEN 'Course approved' ELSE 'Course requires revision' END,
      NEW.title || CASE WHEN NEW.status='APPROVED' THEN ' has been approved.' ELSE ' requires revision. Open review feedback for details.' END,
      CASE WHEN NEW.status='APPROVED' THEN '/instructor/courses/' || NEW.id ELSE '/instructor/reviews' END,
      'decision:' || NEW.id || ':' || txid_current());
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER course_inbox AFTER UPDATE OF status ON courses FOR EACH ROW EXECUTE FUNCTION coursify_course_inbox();

CREATE FUNCTION coursify_enrollment_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE course_title text; instructor uuid; kind text; heading text;
BEGIN
  IF NEW.status NOT IN ('ACTIVE','COMPLETED') OR (TG_OP='UPDATE' AND NEW.status=OLD.status) THEN RETURN NULL; END IF;
  SELECT title,"instructorId" INTO course_title,instructor FROM courses WHERE id=NEW."courseId";
  kind := CASE WHEN NEW.status='COMPLETED' THEN 'COURSE_COMPLETED' ELSE 'ENROLLED' END;
  heading := CASE WHEN NEW.status='COMPLETED' THEN 'Course completed' ELSE 'Enrollment successful' END;
  PERFORM coursify_inbox_add(NEW."userId",'STUDENT',kind,heading,course_title,
    '/student/learning/' || NEW."courseId",kind || ':' || NEW.id);
  PERFORM coursify_inbox_add(instructor,'INSTRUCTOR',kind,
    CASE WHEN NEW.status='COMPLETED' THEN 'A student completed your course' ELSE 'New student enrollment' END,
    course_title,'/instructor/students',kind || ':' || NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER enrollment_inbox AFTER INSERT OR UPDATE OF status ON enrollments FOR EACH ROW EXECUTE FUNCTION coursify_enrollment_inbox();

CREATE FUNCTION coursify_payment_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."successfulPaymentId" IS NOT NULL AND OLD."successfulPaymentId" IS NULL THEN
    PERFORM coursify_inbox_add(NEW."userId",'STUDENT','PAYMENT_RECEIVED','Payment received',NEW."courseTitleSnapshot",
      '/student/purchase-history/' || NEW.id,'payment:' || NEW."successfulPaymentId");
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER payment_inbox AFTER UPDATE OF "successfulPaymentId" ON orders FOR EACH ROW EXECUTE FUNCTION coursify_payment_inbox();

CREATE FUNCTION coursify_refund_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE purchase orders%ROWTYPE;
BEGIN
  IF NEW.status='SUCCEEDED' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    SELECT o.* INTO purchase FROM orders o JOIN payments p ON p."orderId"=o.id WHERE p.id=NEW."paymentId";
    PERFORM coursify_inbox_add(purchase."userId",'STUDENT','REFUND_CONFIRMED','Refund confirmed',purchase."courseTitleSnapshot",
      '/student/purchase-history/' || purchase.id,'refund:' || NEW.id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER refund_inbox AFTER INSERT OR UPDATE OF status ON refunds FOR EACH ROW EXECUTE FUNCTION coursify_refund_inbox();
COMMIT;
