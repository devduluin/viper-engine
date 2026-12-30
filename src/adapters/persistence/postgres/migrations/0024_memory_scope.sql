-- Conversation-scoped memory: a note with scope_key '' is account-wide (previous behaviour); otherwise it equals the
-- memory_scope_key of the conversation scope that owns it (e.g. one Telegram group) and is only visible there.
ALTER TABLE viper_engine.conversations ADD COLUMN memory_scope_key TEXT;
ALTER TABLE viper_engine.memory_notes ADD COLUMN scope_key TEXT NOT NULL DEFAULT '';
CREATE INDEX memory_notes_scope ON viper_engine.memory_notes(actor_id, app_id, tenant_key, scope_key) WHERE status = 'active';
