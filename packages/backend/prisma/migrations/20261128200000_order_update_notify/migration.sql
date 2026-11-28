-- Live updates for the admin dashboard. When an order is created or its payment, fulfilment or
-- payout status changes, tell anyone listening on channel 'order_updated' (the backend's
-- orderUpdates listener, which passes it to admins as the socket event 'order:updated').
-- pg_notify is delivered on commit, so rolled-back changes never announce. Payload = order id.
CREATE OR REPLACE FUNCTION notify_order_updated() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('order_updated', NEW.id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS orders_notify_update ON "orders";
CREATE TRIGGER orders_notify_update
AFTER INSERT OR UPDATE OF payment_status, fulfillment_status, payout_status ON "orders"
FOR EACH ROW EXECUTE FUNCTION notify_order_updated();
