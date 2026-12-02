CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS mobile_push_token ON mobile_push_device (token) WHERE token IS NOT NULL;
