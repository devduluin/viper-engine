-- AB-BA deadlock guard (PLAN V3 P0-D2). PostgresRunStore.mutate locks a run's ancestor chain top-down (root -> leaf)
-- before the run row. Settlement must use the same order inside the trigger: a child that becomes terminal locks its
-- ancestors root -> leaf before satisfying links, waking the parked parent and cancelling its own children, so two
-- concurrent settlements/cancellations on one tree always acquire locks in the same direction and cannot AB-BA
-- deadlock (40P01). This replaces the parent-only lock from 0022 with the full chain. Writers that update runs.status
-- with direct SQL outside PostgresRunStore must lock ancestors top-down first (the target row is locked before any
-- BEFORE trigger fires, so a trigger cannot reorder an external writer's own row lock). SQLite has a single writer.
CREATE OR REPLACE FUNCTION viper_engine.settle_agent_runs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('completed', 'partial', 'failed', 'cancelled') OR OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM viper_engine.runs r WHERE r.id IN (
    WITH RECURSIVE anc AS (
      SELECT id, parent_run_id, depth FROM viper_engine.runs WHERE id = NEW.parent_run_id
      UNION ALL
      SELECT p.id, p.parent_run_id, p.depth FROM viper_engine.runs p JOIN anc ON p.id = anc.parent_run_id
    ) SELECT id FROM anc
  ) ORDER BY r.depth ASC, r.id ASC FOR UPDATE;
  UPDATE viper_engine.run_links SET satisfied_at = NEW.updated_at
    WHERE to_run_id = NEW.id AND kind = 'awaits' AND satisfied_at IS NULL;
  UPDATE viper_engine.runs AS p SET status = 'running', revision = p.revision + 1, updated_at = NEW.updated_at,
      lease_owner = NULL, lease_expires_at = NULL, lease_fence = p.lease_fence + 1
    WHERE p.id = NEW.parent_run_id AND p.status = 'waiting_for_agents'
      AND NOT EXISTS (SELECT 1 FROM viper_engine.run_links l
        WHERE l.from_run_id = p.id AND l.kind = 'awaits' AND l.satisfied_at IS NULL);
  UPDATE viper_engine.runs AS c SET cancel_requested_at = NEW.updated_at, revision = c.revision + 1, updated_at = NEW.updated_at
    WHERE c.parent_run_id = NEW.id AND c.cancel_requested_at IS NULL
      AND c.status NOT IN ('completed', 'partial', 'failed', 'cancelled');
  RETURN NEW;
END $$;
