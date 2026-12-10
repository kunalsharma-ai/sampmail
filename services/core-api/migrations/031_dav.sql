-- Address books and calendars for each mailbox, served to phones and mail apps over CardDAV and CalDAV and edited in
-- the web app. Every change bumps the collection's sync token and stamps the object with it; deletions stay as
-- tombstones so clients can sync only what changed (RFC 6578).
CREATE TABLE dav_collections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id  uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('addressbook', 'calendar')),
  slug        text NOT NULL CHECK (slug ~ '^[A-Za-z0-9._-]{1,100}$'),
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  color       text,
  components  text[] NOT NULL DEFAULT '{}',
  timezone    text,
  sync_token  bigint NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mailbox_id, kind, slug)
);

CREATE TABLE dav_objects (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id uuid NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  uid           text,
  etag          text NOT NULL,
  data          text NOT NULL,
  component     text,
  -- Fields the web app lists and searches without parsing every object.
  title         text NOT NULL DEFAULT '',
  emails        citext[] NOT NULL DEFAULT '{}',
  starts_at     timestamptz,
  ends_at       timestamptz,
  recurring     boolean NOT NULL DEFAULT false,
  done          boolean NOT NULL DEFAULT false,
  rev           bigint NOT NULL,
  deleted       boolean NOT NULL DEFAULT false,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (collection_id, name)
);
CREATE INDEX dav_objects_rev_idx ON dav_objects (collection_id, rev);
CREATE INDEX dav_objects_uid_idx ON dav_objects (collection_id, uid) WHERE NOT deleted;
CREATE INDEX dav_objects_emails_idx ON dav_objects USING gin (emails) WHERE NOT deleted;
CREATE INDEX dav_objects_time_idx ON dav_objects (collection_id, starts_at) WHERE NOT deleted;
