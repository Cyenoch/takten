import type { MigrationDefinition } from "../db/migrator";

const COMMON_SPLIT_TABLES_SQL = `
  CREATE TABLE takten_room_fences (
    room_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('idle', 'claiming', 'active', 'aborted')),
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    owner_server_id TEXT NOT NULL,
    owner_gen BIGINT NOT NULL CHECK (owner_gen >= 1),
    room_incarnation TEXT NOT NULL,
    lease_id TEXT NOT NULL,
    claim_expires_at_ms BIGINT,
    lease_protect_until_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    CHECK (
      (status = 'claiming' AND claim_expires_at_ms IS NOT NULL) OR
      (status IN ('idle', 'active', 'aborted') AND claim_expires_at_ms IS NULL)
    )
  );

  CREATE TABLE room_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    match_id TEXT NOT NULL,
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    step INTEGER NOT NULL CHECK (step >= 0),
    s3_key TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('active', 'gc_marked', 'deleted')),
    created_at_ms BIGINT NOT NULL,
    superseded_at_ms BIGINT,
    gc_marked_at_ms BIGINT,
    deleted_from_s3_at_ms BIGINT
  );

  CREATE INDEX idx_room_snapshots_room_epoch
    ON room_snapshots (room_id, fence_epoch DESC, step DESC);

  CREATE TABLE room_active_snapshots (
    room_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL REFERENCES room_snapshots(snapshot_id) ON DELETE RESTRICT,
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    updated_at_ms BIGINT NOT NULL
  );

  CREATE TABLE snapshot_pins (
    pin_id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL REFERENCES room_snapshots(snapshot_id) ON DELETE RESTRICT,
    holder_id TEXT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    created_at_ms BIGINT NOT NULL
  );

  CREATE INDEX idx_snapshot_pins_expiry
    ON snapshot_pins (snapshot_id, expires_at_ms);
`;

const PG_SPLIT_FUNCTIONS_SQL = `
  CREATE OR REPLACE FUNCTION takten_claim_room(
    p_room_id TEXT,
    p_match_id TEXT,
    p_new_fence BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_room_incarnation TEXT,
    p_lease_id TEXT,
    p_claim_deadline_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_match_id TEXT, out_claim_expires_at_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_budget_ms BIGINT;
  BEGIN
    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    IF v_now_ms > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'claim_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    v_budget_ms := LEAST(GREATEST(p_claim_deadline_ms - v_now_ms, 1), 5000);
    PERFORM set_config('lock_timeout', v_budget_ms::TEXT || 'ms', true);

    INSERT INTO takten_room_fences (
      room_id, match_id, status, fence_epoch, owner_server_id, owner_gen,
      room_incarnation, lease_id, claim_expires_at_ms, lease_protect_until_ms, updated_at_ms
    )
    SELECT
      p_room_id, p_match_id, 'claiming', p_new_fence, p_owner_server_id, p_owner_gen,
      p_room_incarnation, p_lease_id,
      p_claim_deadline_ms,
      p_claim_deadline_ms,
      (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
    WHERE (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= p_claim_deadline_ms
    ON CONFLICT (room_id) DO UPDATE
      SET match_id = EXCLUDED.match_id,
          status = 'claiming',
          fence_epoch = EXCLUDED.fence_epoch,
          owner_server_id = EXCLUDED.owner_server_id,
          owner_gen = EXCLUDED.owner_gen,
          room_incarnation = EXCLUDED.room_incarnation,
          lease_id = EXCLUDED.lease_id,
          claim_expires_at_ms = EXCLUDED.claim_expires_at_ms,
          lease_protect_until_ms = EXCLUDED.lease_protect_until_ms,
          updated_at_ms = EXCLUDED.updated_at_ms
    WHERE (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= p_claim_deadline_ms
      AND takten_room_fences.fence_epoch < EXCLUDED.fence_epoch
      AND (
        takten_room_fences.status IN ('idle', 'aborted')
        OR (takten_room_fences.status = 'claiming' AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT >= takten_room_fences.claim_expires_at_ms)
        OR (takten_room_fences.status = 'active' AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT >= takten_room_fences.lease_protect_until_ms)
      )
    RETURNING takten_room_fences.fence_epoch, takten_room_fences.match_id, takten_room_fences.claim_expires_at_ms
      INTO out_fence_epoch, out_match_id, out_claim_expires_at_ms;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_protected' USING ERRCODE = 'P0002';
    END IF;

    IF (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'claim_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    RETURN NEXT;
  END;
  $fn$;

  CREATE OR REPLACE FUNCTION takten_activate_room(
    p_room_id TEXT,
    p_new_fence BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_lease_id TEXT,
    p_claim_deadline_ms BIGINT,
    p_protect_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_protect_until_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_budget_ms BIGINT;
    v_row_claim_exp_ms BIGINT;
    v_act_deadline_ms BIGINT;
  BEGIN
    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    IF v_now_ms > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    v_budget_ms := LEAST(GREATEST(p_claim_deadline_ms - v_now_ms, 1), 5000);
    PERFORM set_config('lock_timeout', v_budget_ms::TEXT || 'ms', true);

    SELECT claim_expires_at_ms
      INTO v_row_claim_exp_ms
      FROM takten_room_fences
     WHERE room_id = p_room_id
       AND status = 'claiming'
       AND fence_epoch = p_new_fence
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_claiming' USING ERRCODE = 'P0002';
    END IF;

    v_act_deadline_ms := LEAST(v_row_claim_exp_ms, p_claim_deadline_ms);
    IF (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > v_act_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    UPDATE takten_room_fences
       SET status = 'active',
           claim_expires_at_ms = NULL,
           lease_protect_until_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT + p_protect_ms,
           updated_at_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
     WHERE room_id = p_room_id
       AND status = 'claiming'
       AND fence_epoch = p_new_fence
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
       AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= v_act_deadline_ms
    RETURNING fence_epoch, lease_protect_until_ms
      INTO out_fence_epoch, out_protect_until_ms;

    IF NOT FOUND OR (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > v_act_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    RETURN NEXT;
  END;
  $fn$;

  CREATE OR REPLACE FUNCTION takten_renew_room_protect(
    p_room_id TEXT,
    p_fence_epoch BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_lease_id TEXT,
    p_protect_ms BIGINT,
    p_budget_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_protect_until_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_new_protect_ms BIGINT;
  BEGIN
    PERFORM set_config('lock_timeout', LEAST(GREATEST(p_budget_ms, 1), 1500)::TEXT || 'ms', true);
    PERFORM 1
      FROM takten_room_fences
     WHERE room_id = p_room_id
       AND status = 'active'
       AND fence_epoch = p_fence_epoch
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_active' USING ERRCODE = 'P0002';
    END IF;

    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_new_protect_ms := v_now_ms + p_protect_ms;

    UPDATE takten_room_fences
       SET lease_protect_until_ms = GREATEST(lease_protect_until_ms, v_new_protect_ms),
           updated_at_ms = v_now_ms
     WHERE room_id = p_room_id
       AND status = 'active'
       AND fence_epoch = p_fence_epoch
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
    RETURNING fence_epoch, lease_protect_until_ms
      INTO out_fence_epoch, out_protect_until_ms;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_active' USING ERRCODE = 'P0002';
    END IF;

    RETURN NEXT;
  END;
  $fn$;
`;

export const splitRoomMigration: MigrationDefinition = {
  version: 1,
  name: "takten_split_room_fences_and_snapshots",
  sql: {
    sqlite: COMMON_SPLIT_TABLES_SQL,
    pg: `
      ${COMMON_SPLIT_TABLES_SQL}
      ${PG_SPLIT_FUNCTIONS_SQL}
    `,
  },
};
