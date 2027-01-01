// Integration tests for the booking rules. They run against the real database
// on a throwaway event, so they exercise the actual locking behaviour.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { supabaseAdmin as db } from "@/integrations/supabase/client.server";

const hasDb = Boolean(process.env["SUPABASE_URL"] && process.env["SUPABASE_SERVICE_ROLE_KEY"]);

type R = { ok: boolean; error?: string; hold_id?: string; order_id?: string; already_paid?: boolean };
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
  const begin = async (holdId: string, key: string) =>
    (await db.rpc("begin_payment", { p_hold: holdId, p_idempotency_key: key })).data as R;
  const complete = async (holdId: string, key: string, success = true) =>
    (
      await db.rpc("complete_payment", {
        p_hold: holdId,
        p_idempotency_key: key,
        p_success: success,
        p_provider_ref: `test_${key}`,
        p_email: "test@example.com",
      })
    ).data as R;
  const statusOf = async (seatId: number) => {
    const { data } = await db.rpc("get_seat_map", { p_event: eventId });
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
    const ev = await db
      .from("events")
      .insert({ name: `test-${crypto.randomUUID()}`, venue: "test", starts_at: new Date().toISOString() })
      .select("id")
      .single();
    if (ev.error) throw new Error(ev.error.message);
    eventId = ev.data.id;
    const rows = Array.from({ length: 12 }, (_, i) => ({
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
    await db.from("seats").delete().eq("event_id", eventId);
    await db.from("events").delete().eq("id", eventId);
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
    // Simulate a payment stuck beyond the grace period: the hold lapses and someone else gets the seat.
    await db.from("seats").update({ held_until: new Date(Date.now() - 1000).toISOString() }).eq("id", seat(8));
    const other = await hold([seat(8)]);
    expect(other.ok).toBe(true);
    expect(await complete(h.hold_id ?? "", k)).toMatchObject({ ok: false, error: "refund_required" });
    const orders = await db.from("orders").select("id").eq("hold_id", h.hold_id ?? "");
    expect(orders.data).toHaveLength(0);
  });
});
