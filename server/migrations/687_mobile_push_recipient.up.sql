CREATE INDEX CONCURRENTLY mobile_push_recipient ON mobile_push_device (user_id) WHERE NOT revoked;
