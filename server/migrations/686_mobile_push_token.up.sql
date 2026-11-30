CREATE UNIQUE INDEX CONCURRENTLY mobile_push_token ON mobile_push_device (token) WHERE token IS NOT NULL;
