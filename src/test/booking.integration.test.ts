// Integration tests for the booking rules. They run against the real database
// on a throwaway event, so they exercise the actual locking behaviour.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { demoCheckoutAuthorized, payForHoldFlow, type PaymentGateway } from "@/lib/booking.server";
import { supabaseAdmin as db } from "@/integrations/supabase/client.server";

const hasDb = Boolean(process.env["SUPABASE_URL"] && process.env["SUPABASE_SERVICE_ROLE_KEY"]);

type R = { amount_cents?: number; expires_at?: string; gateway_status?: string; ok: boolean; error?: string; hold_id?: string; order_id?: string; already_paid?: boolean };
type MapRow = [number, string, string, number, number, string];

describe.skipIf(!hasDb)("seat booking rules", () => {
  let eventId = "";
  let seats: number[] = [];

  const hold = async (ids: number[], ttl?: number) => {
    const { data, error } = await db.rpc("hold_seats", {
      p_event: eventId,
      p_seat_ids: ids,
      ...(ttl === undefined ? {} : { p_hold_seconds: ttl }),
    });
    if (error) throw new Error(error.message);
    return data as R;
  };
  const checked = <T,>(res: { data: T; error: { message: string } | null }) => {
    if (res.error) throw new Error(res.error.message);
    if (res.data === null) throw new Error("Missing RPC or query result");
    return res.data;
  };
  const begin = async (holdId: string, key: string) =>
    checked(await db.rpc("begin_payment", { p_hold: holdId, p_idempotency_key: key })) as R;
  const complete = async (holdId: string, key: string, success = true) => {
    if (success) checked(await db.rpc("demo_charge", {p_hold:holdId,p_key:key,p_declined:false}));
    return checked(await db.rpc("complete_payment", {
      p_hold: holdId, p_idempotency_key: key, p_success: success,
      p_provider_ref: success ? `mock_ch_${key}` : "", p_email: "test@example.com",
    })) as R;
  };
  const statusOf = async (seatId: number) => {
    const data = checked(await db.rpc("get_seat_map", { p_event: eventId }));
    const rows = (data as { seats: MapRow[] }).seats;
    return rows.find((r) => r[0] === seatId)?.[5];
  };
  const seat = (i: number) => {
    const id = seats[i];
    if (id === undefined) throw new Error("missing test seat");
    return id;
  };
  const key = () => crypto.randomUUID();

  beforeAll(async () => {
    process.env["DEMO_CHECKOUT_CODE"] = TEST_CODE;
    const ev = await db
      .from("events")
      .insert({ name: `test-${crypto.randomUUID()}`, venue: "test", starts_at: new Date().toISOString() })
      .select("id")
      .single();
    if (ev.error) throw new Error(ev.error.message);
    eventId = ev.data.id;
    const rows = Array.from({ length: 80 }, (_, i) => ({
      event_id: eventId,
      section: "T",
      row_label: "A",
      seat_number: i + 1,
      price_cents: 1000,
    }));
    const ins = await db.from("seats").insert(rows).select("id");
    if (ins.error) throw new Error(ins.error.message);
    seats = ins.data.map((r) => r.id).sort((a, b) => a - b);
  });

  afterAll(async () => {
    if (!eventId) return;
    checked(await db.from("seats").delete().eq("event_id", eventId).select("id"));
    checked(await db.from("events").delete().eq("id", eventId).select("id"));
  });

  it("gives a seat to exactly one of 40 people who grab it at the same moment", async () => {
    const results = await Promise.all(Array.from({ length: 40 }, () => hold([seat(0)])));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.error === "seats_unavailable")).toBe(true);
  });

  it("holds several seats all-or-nothing, so overlapping requests never share a seat", async () => {
    const a = [seat(1), seat(2)];
    const b = [seat(2), seat(3)];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => hold(i % 2 === 0 ? a : b).then((r) => ({ r, ids: i % 2 === 0 ? a : b }))),
    );
    const won = results.filter((x) => x.r.ok);
    const claimed = won.flatMap((x) => x.ids);
    expect(won.length).toBeGreaterThanOrEqual(1);
    expect(new Set(claimed).size).toBe(claimed.length);
  });

  it("puts seats back on sale when a hold expires, and refuses payment on the old hold", async () => {
    const first = await hold([seat(4)], 1);
    expect(first.ok).toBe(true);
    expect(await statusOf(seat(4))).toBe("h");
    await new Promise((r) => setTimeout(r, 1300));
    expect(await statusOf(seat(4))).toBe("a");
    const late = await begin(first.hold_id ?? "", key());
    expect(late).toMatchObject({ ok: false, error: "hold_expired" });
    expect((await hold([seat(4)])).ok).toBe(true);
  });

  it("sells held seats once, however many times payment is confirmed", async () => {
    const h = await hold([seat(5), seat(6)]);
    const k = key();
    expect((await begin(h.hold_id ?? "", k)).ok).toBe(true);
    const done = await Promise.all(Array.from({ length: 5 }, () => complete(h.hold_id ?? "", k)));
    expect(done.every((d) => d.ok)).toBe(true);
    expect(new Set(done.map((d) => d.order_id)).size).toBe(1);
    const orders = await db.from("orders").select("id").eq("hold_id", h.hold_id ?? "");
    expect(orders.data).toHaveLength(1);
    expect(await statusOf(seat(5))).toBe("s");
    expect(await begin(h.hold_id ?? "", key())).toMatchObject({ ok: true, already_paid: true });
    expect(await hold([seat(5)])).toMatchObject({ ok: false, error: "seats_unavailable" });
  });

  it("keeps the hold after a declined card so the buyer can retry", async () => {
    const h = await hold([seat(7)]);
    const k = key();
    await begin(h.hold_id ?? "", k);
    expect(await complete(h.hold_id ?? "", k, false)).toMatchObject({ ok: false, error: "payment_declined" });
    expect(await statusOf(seat(7))).toBe("h");
    const k2 = key();
    expect((await begin(h.hold_id ?? "", k2)).ok).toBe(true);
    expect((await complete(h.hold_id ?? "", k2)).ok).toBe(true);
  });

  it("flags a refund instead of selling when a charge lands after the seats were lost", async () => {
    const h = await hold([seat(8)]);
    const k = key();
    await begin(h.hold_id ?? "", k);
    checked(await db.rpc("demo_charge", {p_hold:h.hold_id ?? "",p_key:k,p_declined:false}));
    // Simulate a payment stuck beyond the grace period: the hold lapses and someone else gets the seat.
    checked(await db.from("seats").update({ held_until: new Date(Date.now() - 1000).toISOString() }).eq("id", seat(8)).select("id"));
    const other = await hold([seat(8)]);
    expect(other.ok).toBe(true);
    expect(await complete(h.hold_id ?? "", k)).toMatchObject({ ok: false, error: "refund_required" });
    const orders = await db.from("orders").select("id").eq("hold_id", h.hold_id ?? "");
    expect(orders.data).toHaveLength(0);
  });

  const hid = (r: R) => { expect(r.ok).toBe(true); if (!r.hold_id) throw new Error("Missing hold"); return r.hold_id; };
  const expire = async (h: string) => {
    checked(await db.from("holds").update({ expires_at: new Date(Date.now()-1000).toISOString() }).eq("id",h).select("id"));
    checked(await db.from("seats").update({ held_until: new Date(Date.now()-1000).toISOString() }).eq("hold_id",h).select("id"));
  };
  const TEST_CODE = `test-${crypto.randomUUID()}`;
  const input = (h: string, k: string, demoCode = TEST_CODE) => ({holdId:h,idempotencyKey:k,email:"test@example.com",cardNumber:"4242424242424242",demoCode});

  it("keeps normal holds at five minutes and rejects invalid TTLs and counts", async () => {
    const started=Date.now(); const h=await hold([seat(9)]);
    expect(Date.parse(h.expires_at ?? "")-started).toBeGreaterThanOrEqual(299000);
    expect(Date.parse(h.expires_at ?? "")-started).toBeLessThan(305000);
    expect(await hold([])).toMatchObject({ok:false,error:"invalid_seat_count"});
    expect(await hold([seat(10)],0)).toMatchObject({ok:false,error:"invalid_seat_count"});
    expect(await hold(Array.from({length:7},(_,i)=>seat(10+i)))).toMatchObject({ok:false,error:"invalid_seat_count"});
  });
  it("returns one reservation for simultaneous retries and rejects changed selection",async()=>{
    const request=key();
    const results=await Promise.all(Array.from({length:10},async()=>checked(await db.rpc("hold_seats_retry",{p_event:eventId,p_seat_ids:[seat(10),seat(11)],p_request_key:request})) as R));
    expect(results.every(r=>r.ok)).toBe(true);
    expect(new Set(results.map(r=>r.hold_id)).size).toBe(1);
    expect(checked(await db.rpc("hold_seats_retry",{p_event:eventId,p_seat_ids:[seat(12)],p_request_key:request}))).toMatchObject({ok:false,error:"invalid_request"});
    expect(checked(await db.rpc("get_hold_by_request",{p_request:request}))).toMatchObject({hold_id:results[0]?.hold_id});
  });
  it("does not bind a payment key to another hold",async()=>{
    const a=hid(await hold([seat(12)])),b=hid(await hold([seat(13)])),k=key();
    expect((await begin(a,k)).ok).toBe(true);
    expect(await begin(b,k)).toMatchObject({ok:false,error:"invalid_payment_attempt"});
    expect(await complete(b,k)).toMatchObject({ok:false,error:"invalid_payment_attempt"});
    expect(checked(await db.from("payments").select("hold_id,status").eq("idempotency_key",k).single())).toMatchObject({hold_id:a,status:"pending"});
  });
  it("rejects completion without preparation and conflicting attempts",async()=>{
    const h=hid(await hold([seat(14)])),k=key();
    expect(await complete(h,k)).toMatchObject({ok:false,error:"invalid_payment_attempt"});
    expect((await begin(h,k)).ok).toBe(true);
    expect(await begin(h,key())).toMatchObject({ok:false,error:"payment_in_progress"});
    expect((await begin(h,k)).ok).toBe(true);
    expect(checked(await db.rpc("release_hold",{p_hold:h}))).toMatchObject({ok:false,error:"hold_not_active"});
  });
  it("does not let a stale decline reopen a newer attempt or erase success",async()=>{
    const h=hid(await hold([seat(15)])),old=key(),next=key();
    await begin(h,old); await complete(h,old,false); await begin(h,next);
    expect(await complete(h,old,false)).toMatchObject({ok:false,error:"payment_declined"});
    expect(checked(await db.from("holds").select("status,payment_key").eq("id",h).single())).toMatchObject({status:"paying",payment_key:next});
    const done=await complete(h,next); expect(done.ok).toBe(true);
    expect(await complete(h,next,false)).toMatchObject({ok:true,order_id:done.order_id});
    expect(checked(await db.from("payments").select("status").eq("idempotency_key",next).single())).toMatchObject({status:"succeeded"});
  });
  it("keeps finalization and reclaim atomic under simultaneous expired-seat requests",async()=>{
    for(let i=0;i<8;i++) {
      const ids=[seat(16+i*2),seat(17+i*2)],h=hid(await hold(ids)),k=key();
      await begin(h,k); checked(await db.rpc("demo_charge",{p_hold:h,p_key:k,p_declined:false})); await expire(h);
      const [done,claim]=await Promise.all([complete(h,k),hold(ids)]);
      expect(done).toMatchObject({ok:false,error:"refund_required"}); expect(claim.ok).toBe(true);
      expect(checked(await db.from("orders").select("id").eq("hold_id",h))).toHaveLength(0);
      const rows=checked(await db.from("seats").select("hold_id,status,order_id").in("id",ids));
      expect(rows.every(r=>r.hold_id===claim.hold_id && r.status==="held" && r.order_id===null)).toBe(true);
    }
  }, 30000);
  it("lets finalization win before expiry and prevents reclaim afterward",async()=>{
    const ids=[seat(32),seat(33)],h=hid(await hold(ids)),k=key();
    await begin(h,k); expect((await complete(h,k)).ok).toBe(true);
    expect(await hold(ids)).toMatchObject({ok:false,error:"seats_unavailable"});
    expect(checked(await db.from("seats").select("id").eq("hold_id",h).eq("status","sold"))).toHaveLength(2);
  });
  it("resumes a persisted demo charge without charging again after a lost response",async()=>{
    const h=hid(await hold([seat(34)])),k=key(); await begin(h,k);
    let calls=0;
    const gateway:PaymentGateway={
      async charge(){calls++; checked(await db.rpc("demo_charge",{p_hold:h,p_key:k,p_declined:false})); throw new Error("Lost response");},
      async refund(){throw new Error("Unexpected refund");},
    };
    expect(await payForHoldFlow(input(h,k),gateway)).toMatchObject({ok:false,error:"payment_unknown"});
    expect((await payForHoldFlow(input(h,k),gateway)).ok).toBe(true);
    expect(calls).toBe(1);
    expect(checked(await db.from("payments").select("status").eq("hold_id",h))).toEqual([{status:"succeeded"}]);
  });
  it("records unknown outcomes instead of definite declines and recovers the same attempt",async()=>{
    const h=hid(await hold([seat(35)])),k=key();
    const failing:PaymentGateway={async charge(){throw new Error("Timeout");},async refund(){return {ok:false};}};
    expect(await payForHoldFlow(input(h,k),failing)).toMatchObject({ok:false,error:"payment_unknown"});
    expect(checked(await db.from("payments").select("status,gateway_status").eq("idempotency_key",k).single())).toMatchObject({status:"pending",gateway_status:"unknown"});
    expect((await payForHoldFlow(input(h,k))).ok).toBe(true);
  });
  it("retains refund obligations on failure and confirms one durable refund on retry",async()=>{
    const h=hid(await hold([seat(36)])),k=key(); await begin(h,k);
    checked(await db.rpc("demo_charge",{p_hold:h,p_key:k,p_declined:false}));
    await expire(h); const other=await hold([seat(36)]); expect(other.ok).toBe(true);
    const failing:PaymentGateway={async charge(){throw new Error("Unexpected charge");},async refund(){return {ok:false};}};
    expect(await payForHoldFlow(input(h,k),failing)).toMatchObject({ok:false,error:"refund_required"});
    expect(checked(await db.from("payments").select("status,refunded_at").eq("idempotency_key",k).single())).toMatchObject({status:"refund_required",refunded_at:null});
    expect(await payForHoldFlow(input(h,k))).toMatchObject({ok:false,error:"payment_refunded"});
    const record=checked(await db.from("payments").select("refund_ref,refunded_at").eq("idempotency_key",k).single());
    expect(record.refund_ref).toBeTruthy(); expect(record.refunded_at).toBeTruthy();
    expect(await payForHoldFlow(input(h,k))).toMatchObject({ok:false,error:"payment_refunded"});
    expect(checked(await db.from("payments").select("refund_ref,refunded_at").eq("idempotency_key",k).single())).toEqual(record);
  });
  it("rejects provider references inconsistent with the durable charge",async()=>{
    const h=hid(await hold([seat(37)])),k=key(); await begin(h,k);
    checked(await db.rpc("demo_charge",{p_hold:h,p_key:k,p_declined:false}));
    expect(checked(await db.rpc("complete_payment",{p_hold:h,p_idempotency_key:k,p_success:true,p_provider_ref:"wrong_ref",p_email:"test@example.com"}))).toMatchObject({ok:false,error:"invalid_payment_attempt"});
    expect(checked(await db.from("orders").select("id").eq("hold_id",h))).toHaveLength(0);
  });
  it("makes release idempotent and frees all held seats",async()=>{
    const h=hid(await hold([seat(38),seat(39)]));
    expect(checked(await db.rpc("release_hold",{p_hold:h}))).toMatchObject({ok:true});
    expect(checked(await db.rpc("release_hold",{p_hold:h}))).toMatchObject({ok:true});
    expect(await statusOf(seat(38))).toBe("a"); expect(await statusOf(seat(39))).toBe("a");
  });
  it("denies anonymous table access and direct booking RPCs",async()=>{
    const url=process.env["SUPABASE_URL"],token=process.env["SUPABASE_PUBLISHABLE_KEY"];
    if(!url||!token) throw new Error("Public client credentials required for permission test");
    const anon=createClient(url,token,{auth:{persistSession:false,autoRefreshToken:false,storageKey:`permission-test-${crypto.randomUUID()}`}});
    for (const table of ["seats","holds","orders","payments","events"] as const) {
      expect((await anon.from(table).select("id").limit(1)).error).not.toBeNull();
    }
    expect((await anon.from("seats").update({status:"available"}).eq("id",seat(32))).error).not.toBeNull();
    expect((await anon.rpc("hold_seats",{p_event:eventId,p_seat_ids:[seat(40)]})).error).not.toBeNull();
    expect((await anon.rpc("complete_payment",{p_hold:key(),p_idempotency_key:key(),p_success:true,p_provider_ref:"fake",p_email:"test@example.com"})).error).not.toBeNull();
  });

  it("denies every direct write the public could use to change seats, holds or hold length",async()=>{
    const url=process.env["SUPABASE_URL"],token=process.env["SUPABASE_PUBLISHABLE_KEY"];
    if(!url||!token) throw new Error("Public client credentials required for permission test");
    const anon=createClient(url,token,{auth:{persistSession:false,autoRefreshToken:false,storageKey:`permission-test-${crypto.randomUUID()}`}});
    const h=hid(await hold([seat(70)]));
    const before={
      seats:checked(await db.from("seats").select("id",{count:"exact",head:false}).eq("event_id",eventId)).length,
      holds:checked(await db.from("holds").select("id").eq("event_id",eventId)).length,
      event:checked(await db.from("events").select("hold_seconds").eq("id",eventId).single()),
      seat:checked(await db.from("seats").select("status,hold_id,held_until,price_cents").eq("id",seat(70)).single()),
      hold:checked(await db.from("holds").select("event_id,amount_cents,expires_at").eq("id",h).single()),
    };
    const past=new Date(Date.now()-60_000).toISOString(), future=new Date(Date.now()+3_600_000).toISOString();
    const denied=await Promise.all([
      anon.from("events").update({hold_seconds:99_999_999}).eq("id",eventId),
      anon.from("seats").update({status:"available",hold_id:null,held_until:null}).eq("id",seat(70)),
      anon.from("seats").update({held_until:past}).eq("id",seat(70)),
      anon.from("seats").update({price_cents:1}).eq("id",seat(70)),
      anon.from("seats").insert({event_id:eventId,section:"Floor",row_label:"ZZ",seat_number:1,price_cents:1}),
      anon.from("seats").delete().eq("id",seat(70)),
      anon.from("holds").insert({event_id:eventId,seat_count:0,amount_cents:1,expires_at:future}),
      anon.from("holds").update({event_id:"11111111-1111-4111-8111-111111111111"}).eq("id",h),
      anon.from("holds").update({expires_at:future,amount_cents:1}).eq("id",h),
      anon.from("orders").insert({event_id:eventId,hold_id:h,amount_cents:1,buyer_email:"x@example.com",payment_ref:"fake"}),
      anon.from("payments").insert({hold_id:h,idempotency_key:key(),amount_cents:1,status:"succeeded",gateway_status:"succeeded"}),
      anon.rpc("demo_charge",{p_hold:h,p_key:key(),p_declined:false}),
      anon.rpc("release_hold",{p_hold:h}),
      anon.rpc("begin_payment",{p_hold:h,p_idempotency_key:key()}),
    ]);
    denied.forEach((res,i)=>expect(res.error,`direct call ${i} must be refused`).not.toBeNull());
    expect(checked(await db.from("seats").select("id").eq("event_id",eventId)).length).toBe(before.seats);
    expect(checked(await db.from("holds").select("id").eq("event_id",eventId)).length).toBe(before.holds);
    expect(checked(await db.from("events").select("hold_seconds").eq("id",eventId).single())).toEqual(before.event);
    expect(checked(await db.from("seats").select("status,hold_id,held_until,price_cents").eq("id",seat(70)).single())).toEqual(before.seat);
    expect(checked(await db.from("holds").select("event_id,amount_cents,expires_at").eq("id",h).single())).toEqual(before.hold);
    expect(checked(await db.from("orders").select("id").eq("hold_id",h)).length).toBe(0);
    await db.rpc("release_hold",{p_hold:h});
  },30_000);

  it("expires an uncharged attempt without leaving recovery stuck",async()=>{
    const h=hid(await hold([seat(41)])),k=key(); await begin(h,k); await expire(h);
    expect(await begin(h,k)).toMatchObject({ok:false,error:"hold_expired"});
    expect(await statusOf(seat(41))).toBe("a");
    expect(checked(await db.from("holds").select("status").eq("id",h).single())).toMatchObject({status:"expired"});
  });
  it("accepts the saved access code despite pasted spaces or invisible characters, but not a different code",()=>{
    const original = process.env["DEMO_CHECKOUT_CODE"];
    try {
      process.env["DEMO_CHECKOUT_CODE"] = "  Harbour-Arena-2027\n";
      for (const typed of ["Harbour-Arena-2027", "  Harbour-Arena-2027 ", "Harbour-Arena-2027\n", "\u200BHarbour-Arena\u00A0-2027\uFEFF"]) {
        expect(demoCheckoutAuthorized(typed)).toBe(true);
      }
      for (const typed of ["", "harbour-arena-2027", "Harbour-Arena-2028", "Harbour-Arena-202", "Harbour-Arena-20277"]) {
        expect(demoCheckoutAuthorized(typed)).toBe(false);
      }
      process.env["DEMO_CHECKOUT_CODE"] = " short  code ";
      expect(demoCheckoutAuthorized("shortcode")).toBe(false);
    } finally { process.env["DEMO_CHECKOUT_CODE"] = original; }
  });
  it("refuses demo checkout without the server-held access code and sells nothing",async()=>{
    const h=hid(await hold([seat(60)])),k=key();
    for (const code of ["", "4242424242424242", `${TEST_CODE}x`]) {
      expect(await payForHoldFlow(input(h,k,code))).toEqual({ok:false,error:"checkout_not_authorized"});
    }
    delete process.env["DEMO_CHECKOUT_CODE"];
    try {
      expect(await payForHoldFlow(input(h,k))).toEqual({ok:false,error:"checkout_not_authorized"});
      expect(await payForHoldFlow(input(h,k,""))).toEqual({ok:false,error:"checkout_not_authorized"});
    } finally { process.env["DEMO_CHECKOUT_CODE"] = TEST_CODE; }
    expect(checked(await db.from("payments").select("id").eq("hold_id",h))).toHaveLength(0);
    expect(checked(await db.from("orders").select("id").eq("hold_id",h))).toHaveLength(0);
    expect(checked(await db.from("holds").select("status").eq("id",h).single())).toMatchObject({status:"active"});
    expect(await statusOf(seat(60))).toBe("h");
    expect((await payForHoldFlow(input(h,k))).ok).toBe(true);
    expect(await statusOf(seat(60))).toBe("s");
  },30_000);
  it("requires a recorded charge before accepting successful completion",async()=>{
    const h=hid(await hold([seat(42)])),k=key(); await begin(h,k);
    expect(checked(await db.rpc("complete_payment",{p_hold:h,p_idempotency_key:k,p_success:true,p_provider_ref:`mock_ch_${k}`,p_email:"test@example.com"}))).toMatchObject({ok:false,error:"invalid_payment_attempt"});
  });

});
