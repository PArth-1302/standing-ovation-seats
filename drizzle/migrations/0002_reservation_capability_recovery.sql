CREATE FUNCTION public.get_hold_by_request(p_request uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path=public AS $$ SELECT public.get_hold(id) FROM public.holds WHERE request_key=p_request; $$;
REVOKE EXECUTE ON FUNCTION public.get_hold_by_request(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_hold_by_request(uuid) TO service_role;