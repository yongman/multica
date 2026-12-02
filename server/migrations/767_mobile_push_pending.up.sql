CREATE INDEX CONCURRENTLY IF NOT EXISTS mobile_push_pending ON mobile_push_delivery (next_attempt_at) WHERE outcome = 'pending';
