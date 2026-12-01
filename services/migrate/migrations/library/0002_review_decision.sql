-- Decision of an admin until the workflow has carried it out.
ALTER TABLE templates
    ADD COLUMN decision   jsonb,
    ADD COLUMN decided_at timestamptz;
