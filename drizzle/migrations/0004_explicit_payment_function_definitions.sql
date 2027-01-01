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
   PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
   UPDATE payments SET status='failed',gateway_status='failed',updated_at=clock_timestamp() WHERE id=p.id;
   UPDATE holds SET status='expired' WHERE id=p_hold;
   UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held';
   RETURN jsonb_build_object('ok',false,'error','hold_expired');
 END IF;
 IF h.status='paying' THEN RETURN jsonb_build_object('ok',false,'error','payment_in_progress'); END IF;
 PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
 v_now:=clock_timestamp();
 IF h.status<>'active' OR h.expires_at<=v_now THEN
   IF h.status='active' THEN
     UPDATE holds SET status='expired' WHERE id=p_hold;
     UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held';
   END IF;
   RETURN jsonb_build_object('ok',false,'error','hold_expired');
 END IF;
 SELECT count(*) INTO n FROM seats WHERE hold_id=p_hold AND status='held' AND held_until>v_now;
 IF n<>h.seat_count OR n<1 THEN RETURN jsonb_build_object('ok',false,'error','hold_expired'); END IF;
 v_until:=GREATEST(h.expires_at,v_now+interval '2 minutes');
 UPDATE seats SET held_until=v_until WHERE hold_id=p_hold AND status='held';
 UPDATE holds SET status='paying',expires_at=v_until,payment_key=p_idempotency_key WHERE id=p_hold;
 INSERT INTO payments(hold_id,idempotency_key,amount_cents) VALUES(p_hold,p_idempotency_key,h.amount_cents);
 RETURN jsonb_build_object('ok',true,'already_paid',false,'amount_cents',h.amount_cents,'gateway_status','pending','expires_at',v_until);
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
 IF p_success AND p.gateway_status<>'succeeded' THEN RETURN jsonb_build_object('ok',false,'error','invalid_payment_attempt'); END IF;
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
   RETURN jsonb_build_object('ok',false,'error','payment_declined');
 END IF;
 SELECT count(*) INTO n FROM seats WHERE hold_id=p_hold AND status='held' AND held_until>v_now;
 IF h.status<>'paying' OR h.expires_at<=v_now OR n<>h.seat_count OR n<1 THEN
   UPDATE payments SET status='refund_required',gateway_status='succeeded',provider_ref=p_provider_ref,updated_at=v_now WHERE id=p.id;
   IF h.status='paying' THEN
     UPDATE holds SET status='expired' WHERE id=p_hold;
     UPDATE seats SET status='available',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status='held';
   END IF;
   RETURN jsonb_build_object('ok',false,'error','refund_required');
 END IF;
 INSERT INTO orders(event_id,hold_id,amount_cents,buyer_email,payment_ref) VALUES(h.event_id,p_hold,h.amount_cents,p_email,p_provider_ref) RETURNING id INTO v_order;
 UPDATE seats SET status='sold',order_id=v_order,held_until=NULL WHERE hold_id=p_hold AND status='held';
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>h.seat_count THEN RAISE EXCEPTION 'seat ownership changed during finalization'; END IF;
 UPDATE holds SET status='paid' WHERE id=p_hold;
 UPDATE payments SET status='succeeded',gateway_status='succeeded',provider_ref=p_provider_ref,updated_at=v_now WHERE id=p.id;
 RETURN jsonb_build_object('ok',true,'order_id',v_order);
END $$;