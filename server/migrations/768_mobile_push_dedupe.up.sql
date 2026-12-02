CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS mobile_push_dedupe ON mobile_push_delivery (inbox_id, device_id, generation);
