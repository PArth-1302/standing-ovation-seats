
CREATE TABLE public.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  venue text NOT NULL,
  starts_at timestamptz NOT NULL,
  hold_seconds integer NOT NULL DEFAULT 300,
  max_seats_per_hold integer NOT NULL DEFAULT 6,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paying','paid','expired','released')),
  seat_count integer NOT NULL,
  amount_cents integer NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX holds_event_id_idx ON public.holds (event_id);

CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  hold_id uuid NOT NULL UNIQUE REFERENCES public.holds(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL,
  buyer_email text NOT NULL,
  payment_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_event_id_idx ON public.orders (event_id);

CREATE TABLE public.seats (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  section text NOT NULL,
  row_label text NOT NULL,
  seat_number integer NOT NULL,
  price_cents integer NOT NULL,
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available','held','sold')),
  hold_id uuid REFERENCES public.holds(id) ON DELETE SET NULL,
  held_until timestamptz,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  UNIQUE (event_id, row_label, seat_number),
  CHECK (status <> 'sold' OR order_id IS NOT NULL),
  CHECK (status <> 'held' OR (hold_id IS NOT NULL AND held_until IS NOT NULL))
);
CREATE INDEX seats_hold_id_idx ON public.seats (hold_id);
CREATE INDEX seats_order_id_idx ON public.seats (order_id);

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id uuid NOT NULL REFERENCES public.holds(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL UNIQUE,
  amount_cents integer NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','refund_required')),
  provider_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_hold_id_idx ON public.payments (hold_id);

GRANT ALL ON public.events, public.holds, public.orders, public.seats, public.payments TO service_role;
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

-- Invariant: a sold seat is final.
CREATE FUNCTION public.seats_sold_is_final() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF OLD.status = 'sold' THEN
    RAISE EXCEPTION 'seat % is already sold and cannot change', OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER seats_sold_is_final BEFORE UPDATE ON public.seats
FOR EACH ROW EXECUTE FUNCTION public.seats_sold_is_final();

-- Seat map with effective status (an expired hold reads as available).
CREATE FUNCTION public.get_seat_map(p_event uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'event', (SELECT jsonb_build_object('id', e.id, 'name', e.name, 'venue', e.venue,
                'starts_at', e.starts_at, 'hold_seconds', e.hold_seconds,
                'max_seats_per_hold', e.max_seats_per_hold)
              FROM events e WHERE e.id = p_event),
    'seats', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(s.id, s.section, s.row_label, s.seat_number, s.price_cents,
        CASE WHEN s.status = 'sold' THEN 's'
             WHEN s.status = 'held' AND s.held_until > now() THEN 'h'
             ELSE 'a' END) ORDER BY s.id)
      FROM seats s WHERE s.event_id = p_event), '[]'::jsonb)
  );
$$;

-- Atomically hold a set of seats: all or nothing.
CREATE FUNCTION public.hold_seats(p_event uuid, p_seat_ids bigint[], p_hold_seconds integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_ids bigint[];
  v_n integer;
  v_got integer;
  v_amount integer;
  v_event events%ROWTYPE;
  v_hold uuid;
  v_until timestamptz;
BEGIN
  SELECT * INTO v_event FROM events WHERE id = p_event;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'event_not_found'); END IF;

  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_seat_ids) x;
  v_n := COALESCE(array_length(v_ids, 1), 0);
  IF v_n < 1 OR v_n > v_event.max_seats_per_hold THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_seat_count');
  END IF;

  -- Lock rows in a fixed order (no deadlocks). A concurrent winner makes the
  -- row fail the re-checked predicate once we get the lock, so it drops out.
  WITH locked AS (
    SELECT s.id, s.price_cents FROM seats s
    WHERE s.event_id = p_event AND s.id = ANY (v_ids)
      AND (s.status = 'available' OR (s.status = 'held' AND s.held_until <= now()))
    ORDER BY s.id
    FOR UPDATE
  )
  SELECT count(*), COALESCE(sum(price_cents), 0) INTO v_got, v_amount FROM locked;

  IF v_got <> v_n THEN
    RETURN jsonb_build_object('ok', false, 'error', 'seats_unavailable');
  END IF;

  v_until := now() + make_interval(secs => COALESCE(p_hold_seconds, v_event.hold_seconds));
  INSERT INTO holds (event_id, seat_count, amount_cents, expires_at)
  VALUES (p_event, v_n, v_amount, v_until) RETURNING id INTO v_hold;

  UPDATE seats SET status = 'held', hold_id = v_hold, held_until = v_until
  WHERE id = ANY (v_ids);

  RETURN jsonb_build_object('ok', true, 'hold_id', v_hold, 'expires_at', v_until, 'amount_cents', v_amount);
END $$;

CREATE FUNCTION public.get_hold(p_hold uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'hold_id', h.id,
    'status', CASE WHEN h.status IN ('active','paying') AND h.expires_at <= now() THEN 'expired' ELSE h.status END,
    'expires_at', h.expires_at,
    'amount_cents', h.amount_cents,
    'order_id', (SELECT o.id FROM orders o WHERE o.hold_id = h.id),
    'seats', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'section', s.section,
                 'row_label', s.row_label, 'seat_number', s.seat_number, 'price_cents', s.price_cents) ORDER BY s.id)
               FROM seats s WHERE s.hold_id = h.id), '[]'::jsonb))
  FROM holds h WHERE h.id = p_hold;
$$;

CREATE FUNCTION public.release_hold(p_hold uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'hold_not_found'); END IF;
  IF v_status <> 'active' THEN RETURN jsonb_build_object('ok', false, 'error', 'hold_not_active'); END IF;
  UPDATE holds SET status = 'released' WHERE id = p_hold;
  UPDATE seats SET status = 'available', hold_id = NULL, held_until = NULL
  WHERE hold_id = p_hold AND status = 'held';
  RETURN jsonb_build_object('ok', true);
END $$;

-- Step 1 of paying: lock the hold in and extend it so it cannot expire mid-charge.
CREATE FUNCTION public.begin_payment(p_hold uuid, p_idempotency_key text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_hold holds%ROWTYPE;
  v_until timestamptz;
  v_seats integer;
BEGIN
  SELECT * INTO v_hold FROM holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'hold_not_found'); END IF;

  IF v_hold.status = 'paid' THEN
    RETURN jsonb_build_object('ok', true, 'already_paid', true,
      'order_id', (SELECT id FROM orders WHERE hold_id = p_hold));
  END IF;
  IF v_hold.status = 'paying' AND v_hold.expires_at > now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payment_in_progress');
  END IF;
  IF v_hold.status <> 'active' OR v_hold.expires_at <= now() THEN
    IF v_hold.status IN ('active','paying') THEN
      UPDATE holds SET status = 'expired' WHERE id = p_hold;
      UPDATE seats SET status = 'available', hold_id = NULL, held_until = NULL
      WHERE hold_id = p_hold AND status = 'held';
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'hold_expired');
  END IF;

  v_until := GREATEST(v_hold.expires_at, now() + interval '2 minutes');
  UPDATE seats SET held_until = v_until WHERE hold_id = p_hold AND status = 'held';
  GET DIAGNOSTICS v_seats = ROW_COUNT;
  IF v_seats <> v_hold.seat_count THEN
    RAISE EXCEPTION 'hold % no longer owns all of its seats', p_hold;
  END IF;
  UPDATE holds SET status = 'paying', expires_at = v_until WHERE id = p_hold;

  INSERT INTO payments (hold_id, idempotency_key, amount_cents)
  VALUES (p_hold, p_idempotency_key, v_hold.amount_cents)
  ON CONFLICT (idempotency_key) DO UPDATE SET status = 'pending', updated_at = now();

  RETURN jsonb_build_object('ok', true, 'already_paid', false, 'amount_cents', v_hold.amount_cents);
END $$;

-- Step 2 of paying: record the charge result. Seats become sold and the order
-- is written in the same transaction, or nothing is.
CREATE FUNCTION public.complete_payment(p_hold uuid, p_idempotency_key text, p_success boolean,
  p_provider_ref text, p_email text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_hold holds%ROWTYPE;
  v_order uuid;
  v_seats integer;
BEGIN
  SELECT * INTO v_hold FROM holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'hold_not_found'); END IF;

  IF v_hold.status = 'paid' THEN
    RETURN jsonb_build_object('ok', true, 'order_id', (SELECT id FROM orders WHERE hold_id = p_hold));
  END IF;

  IF NOT p_success THEN
    UPDATE payments SET status = 'failed', updated_at = now() WHERE idempotency_key = p_idempotency_key;
    IF v_hold.status = 'paying' THEN
      UPDATE holds SET status = 'active' WHERE id = p_hold;
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'payment_declined');
  END IF;

  -- Money was taken. Only finalise if this hold still owns every seat.
  SELECT count(*) INTO v_seats FROM seats WHERE hold_id = p_hold AND status = 'held';
  IF v_hold.status <> 'paying' OR v_seats <> v_hold.seat_count THEN
    UPDATE payments SET status = 'refund_required', provider_ref = p_provider_ref, updated_at = now()
    WHERE idempotency_key = p_idempotency_key;
    RETURN jsonb_build_object('ok', false, 'error', 'refund_required');
  END IF;

  INSERT INTO orders (event_id, hold_id, amount_cents, buyer_email, payment_ref)
  VALUES (v_hold.event_id, p_hold, v_hold.amount_cents, p_email, p_provider_ref)
  RETURNING id INTO v_order;
  UPDATE seats SET status = 'sold', order_id = v_order, held_until = NULL
  WHERE hold_id = p_hold AND status = 'held';
  UPDATE holds SET status = 'paid' WHERE id = p_hold;
  UPDATE payments SET status = 'succeeded', provider_ref = p_provider_ref, updated_at = now()
  WHERE idempotency_key = p_idempotency_key;

  RETURN jsonb_build_object('ok', true, 'order_id', v_order);
END $$;

REVOKE EXECUTE ON FUNCTION public.get_seat_map(uuid), public.hold_seats(uuid, bigint[], integer),
  public.get_hold(uuid), public.release_hold(uuid), public.begin_payment(uuid, text),
  public.complete_payment(uuid, text, boolean, text, text), public.seats_sold_is_final()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_seat_map(uuid), public.hold_seats(uuid, bigint[], integer),
  public.get_hold(uuid), public.release_hold(uuid), public.begin_payment(uuid, text),
  public.complete_payment(uuid, text, boolean, text, text) TO service_role;

-- Demo show: 20 rows x 32 seats = 640 seats in three price tiers.
INSERT INTO public.events (id, name, venue, starts_at)
VALUES ('11111111-1111-4111-8111-111111111111', 'Neon Tides — The Afterglow Tour', 'Harbour Arena', '2027-03-20 19:30:00+00');

INSERT INTO public.seats (event_id, section, row_label, seat_number, price_cents)
SELECT '11111111-1111-4111-8111-111111111111',
  CASE WHEN r <= 6 THEN 'Floor' WHEN r <= 13 THEN 'Lower Bowl' ELSE 'Upper Bowl' END,
  chr(64 + r), n,
  CASE WHEN r <= 6 THEN 18000 WHEN r <= 13 THEN 12000 ELSE 7500 END
FROM generate_series(1, 20) r, generate_series(1, 32) n
ORDER BY r, n;
