DO $$ DECLARE definition text; BEGIN
 SELECT pg_get_functiondef('public.begin_payment(uuid,text)'::regprocedure) INTO definition;
 definition:=replace(definition,'IF p.gateway_status IN (''succeeded'',''unknown'') OR h.expires_at>clock_timestamp() THEN','IF p.gateway_status IN (''succeeded'',''unknown'') OR h.expires_at>clock_timestamp() THEN');
 definition:=replace(definition,'END IF;
 END IF;
 IF h.status=''paying'' THEN','END IF;
 PERFORM id FROM seats WHERE hold_id=p_hold ORDER BY id FOR UPDATE;
 UPDATE payments SET status=''failed'',gateway_status=''failed'',updated_at=clock_timestamp() WHERE id=p.id;
 UPDATE holds SET status=''expired'' WHERE id=p_hold;
 UPDATE seats SET status=''available'',hold_id=NULL,held_until=NULL WHERE hold_id=p_hold AND status=''held'';
 RETURN jsonb_build_object(''ok'',false,''error'',''hold_expired'');
 END IF;
 IF h.status=''paying'' THEN');
 EXECUTE definition;
 SELECT pg_get_functiondef('public.complete_payment(uuid,text,boolean,text,text)'::regprocedure) INTO definition;
 definition:=replace(definition,'IF p_success IS NULL OR','IF p_success AND p.gateway_status<>''succeeded'' THEN RETURN jsonb_build_object(''ok'',false,''error'',''invalid_payment_attempt''); END IF;
 IF p_success IS NULL OR');
 EXECUTE definition;
END $$;