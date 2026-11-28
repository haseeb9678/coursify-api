CREATE OR REPLACE FUNCTION coursify_course_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_key text; feedback text;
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
    IF NEW.status='REJECTED' THEN
      SELECT "feedback" INTO feedback FROM course_reviews
        WHERE "courseId"=NEW.id AND decision='REJECTED'
        ORDER BY "createdAt" DESC, id DESC LIMIT 1;
    END IF;
    PERFORM coursify_inbox_add(NEW."instructorId",'INSTRUCTOR','COURSE_' || NEW.status::text,
      CASE WHEN NEW.status='APPROVED' THEN 'Course approved' ELSE 'Course requires revision' END,
      NEW.title || CASE WHEN NEW.status='APPROVED' THEN ' has been approved.'
        ELSE ' requires revision.' || CASE WHEN NULLIF(BTRIM(feedback),'') IS NULL THEN ''
          ELSE ' Feedback: ' || feedback END END,
      CASE WHEN NEW.status='APPROVED' THEN '/instructor/courses/' || NEW.id ELSE '/instructor/reviews' END,
      'decision:' || NEW.id || ':' || txid_current());
  END IF;
  RETURN NULL;
END $$;
