-- V7: simulated sign-ins live in platform HTTP sessions, which can't be enumerated to end
-- another operator's sessions (legacy: DELETE FROM Session WHERE operatorId = ?). Instead,
-- a sign-in older than sessions_revoked_at is refused (SimSessionService.current).
ALTER TABLE sim_operator ADD COLUMN sessions_revoked_at timestamptz;
