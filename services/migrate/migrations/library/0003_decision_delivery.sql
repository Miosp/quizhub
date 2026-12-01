-- False until the decision has reached a workflow, which then carries it out.
ALTER TABLE templates ADD COLUMN decision_delivered boolean NOT NULL DEFAULT false;
