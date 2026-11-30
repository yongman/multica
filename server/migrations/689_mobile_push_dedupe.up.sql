CREATE UNIQUE INDEX CONCURRENTLY mobile_push_dedupe ON mobile_push_delivery (inbox_id, device_id, generation);
