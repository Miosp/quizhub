CREATE TABLE hosts (
    id           text PRIMARY KEY,
    display_name text NOT NULL,
    plan         text NOT NULL DEFAULT 'free',
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE publish_usage (
    submission_id uuid PRIMARY KEY,
    host_id       text NOT NULL REFERENCES hosts (id),
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX publish_usage_host ON publish_usage (host_id, created_at);
