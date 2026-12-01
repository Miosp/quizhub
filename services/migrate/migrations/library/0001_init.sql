CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE templates (
    id              uuid PRIMARY KEY,
    -- NULL for the templates seeded with the application.
    host_id         text,
    author_name     text NOT NULL,
    title           text NOT NULL,
    description     text NOT NULL DEFAULT '',
    questions       jsonb NOT NULL,
    status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'in_review', 'published', 'rejected')),
    reject_reason   text,
    -- Moderation workflow bookkeeping.
    task_token           text,
    attempt              integer NOT NULL DEFAULT 0,
    execution_started_at timestamptz,
    submitted_at    timestamptz NOT NULL DEFAULT now(),
    published_at    timestamptz,
    copy_count      bigint NOT NULL DEFAULT 0,
    times_played    bigint NOT NULL DEFAULT 0,
    answers_total   bigint NOT NULL DEFAULT 0,
    answers_correct bigint NOT NULL DEFAULT 0
);

CREATE INDEX templates_status ON templates (status, published_at DESC);
CREATE INDEX templates_title_trgm ON templates USING gin (title gin_trgm_ops);

CREATE TABLE quizzes (
    id                 uuid PRIMARY KEY,
    host_id            text NOT NULL,
    title              text NOT NULL,
    questions          jsonb NOT NULL,
    source_template_id uuid REFERENCES templates (id),
    updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quizzes_host ON quizzes (host_id, updated_at DESC);

CREATE TABLE ratings (
    template_id uuid NOT NULL REFERENCES templates (id),
    host_id     text NOT NULL,
    stars       smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
    PRIMARY KEY (template_id, host_id)
);

CREATE TABLE game_results (
    game_id      uuid PRIMARY KEY,
    host_id      text NOT NULL,
    template_id  uuid REFERENCES templates (id),
    title        text NOT NULL,
    player_count integer NOT NULL,
    questions    jsonb NOT NULL,
    finished_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX game_results_host ON game_results (host_id, finished_at DESC);
