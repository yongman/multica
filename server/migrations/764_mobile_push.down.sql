DROP TRIGGER IF EXISTS inbox_mobile_push ON inbox_item;
DROP FUNCTION IF EXISTS enqueue_mobile_push();
DROP TABLE IF EXISTS mobile_push_delivery;
DROP TABLE IF EXISTS mobile_push_device;
