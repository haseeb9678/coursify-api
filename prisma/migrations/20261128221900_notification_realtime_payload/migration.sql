CREATE OR REPLACE FUNCTION coursify_inbox_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(
    'coursify_inbox',
    json_build_object(
      'event', 'new',
      'user', NEW."recipientId",
      'role', NEW.audience,
      'id', NEW.id,
      'type', NEW.type
    )::text
  );
  RETURN NULL;
END $$;
