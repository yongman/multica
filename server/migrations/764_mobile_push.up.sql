-- Keep existing registrations and deliveries on forks that applied mobile
-- push before these migrations were moved after the upstream migrations.
CREATE TABLE IF NOT EXISTS mobile_push_device (
    id uuid PRIMARY KEY,
    secret_hash text NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    binding_id uuid,
    user_id uuid,
    token text,
    package_name text NOT NULL DEFAULT '',
    revoked boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mobile_push_delivery (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    inbox_id uuid NOT NULL,
    device_id uuid NOT NULL,
    generation bigint NOT NULL,
    binding_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour',
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_id uuid,
    lease_until timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    outcome text NOT NULL DEFAULT 'pending',
    provider_id text
);

-- Capturing the endpoint snapshot in the insert transaction prevents a crash
-- between inbox commit and event publication from losing the sending intent.
CREATE OR REPLACE FUNCTION enqueue_mobile_push() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.recipient_type = 'member' AND NEW.issue_id IS NOT NULL THEN
        INSERT INTO mobile_push_delivery (inbox_id, device_id, generation, binding_id)
        SELECT NEW.id, d.id, d.generation, d.binding_id
        FROM mobile_push_device d
        WHERE d.user_id = NEW.recipient_id AND NOT d.revoked AND d.token IS NOT NULL
          AND d.binding_id IS NOT NULL AND d.updated_at > now() - interval '30 days';
    END IF;
    RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER inbox_mobile_push AFTER INSERT ON inbox_item
FOR EACH ROW EXECUTE FUNCTION enqueue_mobile_push();
