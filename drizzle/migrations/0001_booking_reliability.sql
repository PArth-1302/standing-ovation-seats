ALTER TABLE public.holds ADD COLUMN request_key uuid, ADD COLUMN payment_key text;
CREATE UNIQUE INDEX holds_request_key_idx ON public.holds(request_key) WHERE request_key IS NOT NULL;
ALTER TABLE public.payments ADD COLUMN gateway_status text NOT NULL DEFAULT 'pending', ADD COLUMN refund_ref text, ADD COLUMN refunded_at timestamptz;
UPDATE public.payments SET gateway_status = CASE WHEN status IN ('succeeded','refund_required') THEN 'succeeded' WHEN status='failed' THEN 'failed' ELSE 'pending' END;
REVOKE ALL ON public.events, public.holds, public.orders, public.seats, public.payments FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.seats_id_seq FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.hold_seats(p_event uuid, p_seat_ids bigint[], p_hold_seconds integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_ids bigint[]; v_n integer; v_got integer; v_amount integer; v_event events%ROWTYPE; v_hold uuid; v_until timestamptz; v_now timestamptz;
BEGIN
 SELECT * INTO v_event FROM events WHERE id=p_event;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','event_not_found'); END IF;
 SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_seat_ids) x WHERE x IS NOT NULL;
 v_n:=COALESCE(array_length(v_ids,1),0);
 IF v_n<1 OR v_n>v_event.max_seats_per_hold OR (p_hold_seconds IS NOT NULL AND (p_hold_seconds<1 OR p_hold_seconds>v_event.hold_seconds)) THEN RETURN jsonb_build_object('ok',false,'error','invalid_seat_count'); END IF;
 PERFORM s.id FROM seats s WHERE s.event_id=p_event AND s.id=ANY(v_ids) ORDER BY s.id FOR UPDATE;
 v_now:=clock_timestamp();
 SELECT count(*),COALESCE(sum(price_cents),0) INTO v_got,v_amount FROM seats WHERE event_id=p_event AND id=ANY(v_ids) AND (status='available' OR (status='held' AND held_until<=v_now));
 IF v_got<>v_n THEN RETURN jsonb_build_object('ok',false,'error','seats_unavailable'); END IF;
 v_until:=v_now+make_interval(secs=>COALESCE(p_hold_seconds,v_event.hold_seconds));
 INSERT INTO holds(event_id,seat_count,amount_cents,expires_at) VALUES(p_event,v_n,v_amount,v_until) RETURNING id INTO v_hold;
 UPDATE seats SET status='held',hold_id=v_hold,held_until=v_until WHERE id=ANY(v_ids) AND event_id=p_event;
 RETURN jsonb_build_object('ok',true,'hold_id',v_hold,'expires_at',v_until,'amount_cents',v_amount);
END $$;

CREATE FUNCTION public.hold_seats_retry(p_event uuid,p_seat_ids bigint[],p_request_key uuid) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE h holds%ROWTYPE; r jsonb; ids bigint[]; original_ids bigint[];
BEGIN
 IF p_request_key IS NULL THEN RETURN jsonb_build_object('ok',false,'error','invalid_request'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_key::text,0));
 SELECT * INTO h FROM holds WHERE request_key=p_request_key;
 IF FOUND THEN
 SELECT array_agg(DISTINCT x ORDER BY x) INTO ids FROM unnest(p_seat_ids) x;
 SELECT array_agg(id ORDER BY id) INTO original_ids FROM seats WHERE hold_id=h.id;
 IF h.event_id<>p_event OR ids IS DISTINCT FROM original_ids THEN RETURN jsonb_build_object('ok',false,'error','invalid_request'); END IF;
 IF h.status NOT IN ('active','paying') OR h.expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('ok',false,'error','hold_expired'); END IF;
 RETURN jsonb_build_object('ok',true,'hold_id',h.id,'expires_at',h.expires_at,'amount_cents',h.amount_cents);
 END IF;
 r:=hold_seats(p_event,p_seat_ids);
 IF (r->>'ok')::boolean THEN UPDATE holds SET request_key=p_request_key WHERE id=(r->>'hold_id')::uuid; END IF;
 RETURN r;
END $$;

CREATE OR REPLACE FUNCTION public.release_hold(p_hold uuid) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE h holds%ROWTYPE;
BEGIN
 SELECT * INTO h FROM holds WHERE id=p_hold FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','hold_not_found'); END IF;
 IF h.status='released' THEN RETURN jsonb_build_object('ok',true); END IF;
 IF h.status<>'active' THEN RETURN jsonb_build_object('ok',false,'error','hold_not_active'); END IF;
 PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
 UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held';
 UPDATE holds SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'released' END WHERE id=p_hold;
 RETURN jsonb_build_object('ok',true);
END $$;

CREATE OR REPLACE FUNCTION public.begin_payment(p_hold uuid,p_idempotency_key text) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE h holds%ROWTYPE; p payments%ROWTYPE; v_until timestamptz; v_now timestamptz; n integer;
BEGIN
 SELECT * INTO h FROM holds WHERE id=p_hold FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','hold_not_found'); END IF;
 IF p_idempotency_key IS NULL OR length(p_idempotency_key)<1 OR length(p_idempotency_key)>128 THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key,1));
 SELECT * INTO p FROM payments WHERE idempotency_key=p_idempotency_key FOR UPDATE;
 IF FOUND AND p.hold_id<>p_hold THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF h.status='paid' THEN RETURN jsonb_build_object('ok',true,'already_paid',true,'order_id',(SELECT id FROM orders WHERE hold_id=p_hold)); END IF;
 IF p.id IS NOT NULL THEN
 IF p.status='failed' THEN RETURN jsonb_build_object('ok',false,'error','payment_declined'); END IF;
 IF p.status='refund_required' THEN RETURN jsonb_build_object('ok',false,'error',CASE WHEN p.refunded_at IS NULL THEN 'refund_required' ELSE 'payment_refunded' END); END IF;
 IF h.payment_key IS DISTINCT FROM p_idempotency_key THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p.gateway_status IN ('succeeded','unknown') OR h.expires_at>clock_timestamp() THEN
 RETURN jsonb_build_object('ok',true,'already_paid',false,'amount_cents',p.amount_cents,'gateway_status',p.gateway_status,'provider_ref',p.provider_ref,'expires_at',h.expires_at);
 END IF;
 END IF;
 IF h.status='paying' THEN RETURN jsonb_build_object('ok',false,'error','payment_in_progress'); END IF;
 PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
 v_now:=clock_timestamp();
 IF h.status<>'active' OR h.expires_at<=v_now THEN
 IF h.status='active' THEN UPDATE holds SET status='expired' WHERE id=p_hold; UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held'; END IF;
 RETURN jsonb_build_object('ok',false,'error','hold_expired'); END IF;
 SELECT count(*) INTO n FROM seats WHERE hold_id=p_hold AND status='held' AND held_until>v_now;
 IF n<>h.seat_count THEN RETURN jsonb_build_object('ok',false,'error','hold_expired'); END IF;
 v_until:=GREATEST(h.expires_at,v_now+interval '2 minutes');
 UPDATE seats SET held_until=v_until WHERE hold_id=p_hold AND status='held';
 UPDATE holds SET status='paying',expires_at=v_until,payment_key=p_idempotency_key WHERE id=p_hold;
 INSERT INTO payments(hold_id,idempotency_key,amount_cents) VALUES(p_hold,p_idempotency_key,h.amount_cents);
 RETURN jsonb_build_object('ok',true,'already_paid',false,'amount_cents',h.amount_cents,'gateway_status','pending','expires_at',v_until);
END $$;

CREATE FUNCTION public.demo_charge(p_hold uuid,p_key text,p_declined boolean) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE h holds%ROWTYPE; p payments%ROWTYPE;
BEGIN
 SELECT * INTO h FROM holds WHERE id=p_hold FOR UPDATE;
 SELECT * INTO p FROM payments WHERE hold_id=p_hold AND idempotency_key=p_key FOR UPDATE;
 IF p.id IS NULL OR h.payment_key IS DISTINCT FROM p_key THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p.gateway_status IN ('succeeded','failed') THEN RETURN jsonb_build_object('ok',p.gateway_status='succeeded','ref',p.provider_ref,'error',CASE WHEN p.gateway_status='failed' THEN 'payment_declined' ELSE NULL END); END IF;
 IF h.status<>'paying' OR h.expires_at<=clock_timestamp() THEN
 UPDATE payments SET gateway_status='failed',status='failed',updated_at=clock_timestamp() WHERE id=p.id;
 RETURN jsonb_build_object('ok',false,'error','hold_expired'); END IF;
 UPDATE payments SET gateway_status=CASE WHEN p_declined THEN 'failed' ELSE 'succeeded' END,provider_ref=CASE WHEN p_declined THEN NULL ELSE 'mock_ch_'||p_key END,updated_at=clock_timestamp() WHERE id=p.id;
 RETURN jsonb_build_object('ok',NOT p_declined,'ref',CASE WHEN p_declined THEN NULL ELSE 'mock_ch_'||p_key END,'error',CASE WHEN p_declined THEN 'payment_declined' ELSE NULL END);
END $$;

CREATE OR REPLACE FUNCTION public.complete_payment(p_hold uuid,p_idempotency_key text,p_success boolean,p_provider_ref text,p_email text) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE h holds%ROWTYPE; p payments%ROWTYPE; v_order uuid; n integer; v_now timestamptz;
BEGIN
 SELECT * INTO h FROM holds WHERE id=p_hold FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','hold_not_found'); END IF;
 SELECT * INTO p FROM payments WHERE hold_id=p_hold AND idempotency_key=p_idempotency_key FOR UPDATE;
 IF p.id IS NULL OR p.amount_cents<>h.amount_cents THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p.status='succeeded' THEN RETURN jsonb_build_object('ok',true,'order_id',(SELECT id FROM orders WHERE hold_id=p_hold)); END IF;
 IF p.status='refund_required' THEN RETURN jsonb_build_object('ok',false,'error',CASE WHEN p.refunded_at IS NULL THEN 'refund_required' ELSE 'payment_refunded' END); END IF;
 IF p.status='failed' THEN RETURN jsonb_build_object('ok',false,'error','payment_declined'); END IF;
 IF h.payment_key IS DISTINCT FROM p_idempotency_key THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p_success IS NULL OR (p_success AND (COALESCE(p_provider_ref,'')='' OR COALESCE(p_email,'')='')) THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p.gateway_status='succeeded' AND (NOT p_success OR p.provider_ref IS DISTINCT FROM p_provider_ref) THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 IF p.gateway_status='failed' AND p_success THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
 v_now:=clock_timestamp();
 IF NOT p_success THEN
 UPDATE payments SET status='failed',gateway_status='failed',updated_at=v_now WHERE id=p.id;
 IF h.status='paying' THEN
 UPDATE holds SET status=CASE WHEN expires_at<=v_now THEN 'expired' ELSE 'active' END WHERE id=p_hold;
 IF h.expires_at<=v_now THEN UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held'; END IF;
 END IF;
 RETURN jsonb_build_object('ok',false,'error','payment_declined'); END IF;
 SELECT count(*) INTO n FROM seats WHERE hold_id=p_hold AND status='held' AND held_until>v_now;
 IF h.status<>'paying' OR h.expires_at<=v_now OR n<>h.seat_count THEN
 UPDATE payments SET status='refund_required',gateway_status='succeeded',provider_ref=p_provider_ref,updated_at=v_now WHERE id=p.id;
 IF h.status='paying' THEN UPDATE holds SET status='expired' WHERE id=p_hold; UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held'; END IF;
 RETURN jsonb_build_object('ok',false,'error','refund_required'); END IF;
 INSERT INTO orders(event_id,hold_id,amount_cents,buyer_email,payment_ref) VALUES(h.event_id,p_hold,h.amount_cents,p_email,p_provider_ref) RETURNING id INTO v_order;
 UPDATE seats SET status='sold',order_id=v_order,held_until=NULL WHERE hold_id=p_hold AND status='held';
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>h.seat_count THEN RAISE EXCEPTION 'seat ownership changed during finalization'; END IF;
 UPDATE holds SET status='paid' WHERE id=p_hold;
 UPDATE payments SET status='succeeded',gateway_status='succeeded',provider_ref=p_provider_ref,updated_at=v_now WHERE id=p.id;
 RETURN jsonb_build_object('ok',true,'order_id',v_order);
END $$;

CREATE FUNCTION public.record_payment_unknown(p_hold uuid,p_key text) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 PERFORM id FROM holds WHERE id=p_hold FOR UPDATE;
 UPDATE payments SET gateway_status='unknown',updated_at=clock_timestamp() WHERE hold_id=p_hold AND idempotency_key=p_key AND status='pending' AND gateway_status='pending';
 RETURN jsonb_build_object('ok',true);
END $$;
CREATE FUNCTION public.confirm_demo_refund(p_hold uuid,p_key text,p_ref text) RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE p payments%ROWTYPE;
BEGIN
 PERFORM id FROM holds WHERE id=p_hold FOR UPDATE;
 SELECT * INTO p FROM payments WHERE hold_id=p_hold AND idempotency_key=p_key FOR UPDATE;
 IF p.id IS NULL OR p.status<>'refund_required' OR COALESCE(p_ref,'')='' THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
 UPDATE payments SET refund_ref=COALESCE(refund_ref,p_ref),refunded_at=COALESCE(refunded_at,clock_timestamp()),updated_at=clock_timestamp() WHERE id=p.id;
 RETURN jsonb_build_object('ok',false,'error','payment_refunded');
END $$;
CREATE FUNCTION public.get_payment_attempt(p_hold uuid,p_key text) RETURNS jsonb LANGUAGE sql STABLE SET search_path=public AS $$
 SELECT jsonb_build_object('status',status,'gateway_status',gateway_status,'provider_ref',provider_ref,'refunded_at',refunded_at,'amount_cents',amount_cents) FROM payments WHERE hold_id=p_hold AND idempotency_key=p_key;
$$;
CREATE OR REPLACE FUNCTION public.get_hold(p_hold uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path=public AS $$
 SELECT jsonb_build_object('hold_id',h.id,'status',CASE WHEN h.status='active' AND h.expires_at<=now() THEN 'expired' WHEN h.status='paying' AND h.expires_at<=now() AND NOT EXISTS(SELECT 1 FROM payments p WHERE p.hold_id=h.id AND p.status IN ('pending','refund_required') AND p.refunded_at IS NULL) THEN 'expired' ELSE h.status END,'expires_at',h.expires_at,'amount_cents',h.amount_cents,'payment_key',h.payment_key,'payment_status',(SELECT status FROM payments WHERE hold_id=h.id AND idempotency_key=h.payment_key),'refunded_at',(SELECT refunded_at FROM payments WHERE hold_id=h.id AND idempotency_key=h.payment_key),'order_id',(SELECT id FROM orders WHERE hold_id=h.id),'seats',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'section',s.section,'row_label',s.row_label,'seat_number',s.seat_number,'price_cents',s.price_cents) ORDER BY s.id) FROM seats s WHERE s.hold_id=h.id),'[]'::jsonb)) FROM holds h WHERE h.id=p_hold;
$$;
REVOKE EXECUTE ON FUNCTION public.hold_seats_retry(uuid,bigint[],uuid), public.demo_charge(uuid,text,boolean),public.record_payment_unknown(uuid,text),public.confirm_demo_refund(uuid,text,text),public.get_payment_attempt(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.hold_seats_retry(uuid,bigint[],uuid), public.demo_charge(uuid,text,boolean),public.record_payment_unknown(uuid,text),public.confirm_demo_refund(uuid,text,text),public.get_payment_attempt(uuid,text) TO service_role;