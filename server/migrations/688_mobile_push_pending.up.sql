CREATE INDEX CONCURRENTLY mobile_push_pending ON mobile_push_delivery (next_attempt_at) WHERE outcome = 'pending';
