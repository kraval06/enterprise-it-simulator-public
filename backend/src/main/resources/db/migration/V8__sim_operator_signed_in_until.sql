-- V8: who is signed in to the staff console right now. Legacy derived this from its Session
-- table (excludedRequesterIds: a signed-in technician is never a generated ticket's requester);
-- simulated sign-ins live in platform HTTP sessions, so sign-in records the expiry here and
-- sign-out or revocation clears it.
ALTER TABLE sim_operator ADD COLUMN signed_in_until timestamptz;
