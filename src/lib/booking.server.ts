// Server-only booking logic. Every state change is one SQL function call, so
// each step is a single database transaction (see drizzle/migrations).
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { BookingError, HoldDetails, HoldResult, PayResult, SeatMap } from "./booking";

type RpcResult<T> = T | { ok: false; error: BookingError };

function unwrap<T>(res: { data: unknown; error: { message: string } | null }, what: string): T {
  if (res.error) {
    console.error(`[booking] ${what} failed: ${res.error.message}`);
    throw new Error(`${what} failed`);
  }
  return res.data as T;
}

export async function fetchSeatMap(eventId: string): Promise<SeatMap> {
  return unwrap<SeatMap>(await supabaseAdmin.rpc("get_seat_map", { p_event: eventId }), "get_seat_map");
}

export async function fetchHold(holdId: string): Promise<HoldDetails | null> {
  return unwrap<HoldDetails | null>(await supabaseAdmin.rpc("get_hold", { p_hold: holdId }), "get_hold");
}

export async function holdSeatsInDb(eventId: string, seatIds: number[]): Promise<HoldResult> {
  return unwrap<HoldResult>(
    await supabaseAdmin.rpc("hold_seats", { p_event: eventId, p_seat_ids: seatIds }),
    "hold_seats",
  );
}

export async function releaseHoldInDb(holdId: string): Promise<{ ok: boolean }> {
  return unwrap<{ ok: boolean }>(await supabaseAdmin.rpc("release_hold", { p_hold: holdId }), "release_hold");
}

// ---------------------------------------------------------------------------
// Mock payment gateway. Stands in for Stripe/Adyen: it honours an idempotency
// key and can refund. Any card ending in 0002 is declined.
// ---------------------------------------------------------------------------
type ChargeResult = { ok: true; ref: string } | { ok: false };

async function chargeCard(input: {
  amountCents: number;
  cardNumber: string;
  idempotencyKey: string;
}): Promise<ChargeResult> {
  await new Promise((r) => setTimeout(r, 600));
  if (input.cardNumber.endsWith("0002")) return { ok: false };
  return { ok: true, ref: `mock_ch_${input.idempotencyKey}` };
}

async function refundCharge(ref: string): Promise<void> {
  console.warn(`[booking] refunded charge ${ref}`);
}

/**
 * Pay for a hold. Three steps, each safe to retry:
 *  1. begin_payment   – lock the hold in and extend it so it cannot expire mid-charge
 *  2. charge the card – outside any database transaction
 *  3. complete_payment – seats become sold and the order is written atomically,
 *     or, if the seats were somehow lost, the charge is refunded.
 */
export async function payForHoldFlow(input: {
  holdId: string;
  idempotencyKey: string;
  cardNumber: string;
  email: string;
}): Promise<PayResult> {
  type Begin = RpcResult<{ ok: true; already_paid: boolean; order_id?: string; amount_cents?: number }>;
  const begin = unwrap<Begin>(
    await supabaseAdmin.rpc("begin_payment", {
      p_hold: input.holdId,
      p_idempotency_key: input.idempotencyKey,
    }),
    "begin_payment",
  );
  if (!begin.ok) return begin;
  if (begin.already_paid && begin.order_id) return { ok: true, order_id: begin.order_id };

  let charge: ChargeResult;
  try {
    charge = await chargeCard({
      amountCents: begin.amount_cents ?? 0,
      cardNumber: input.cardNumber,
      idempotencyKey: input.idempotencyKey,
    });
  } catch (err) {
    console.error("[booking] gateway error", err);
    charge = { ok: false };
  }

  const done = unwrap<PayResult>(
    await supabaseAdmin.rpc("complete_payment", {
      p_hold: input.holdId,
      p_idempotency_key: input.idempotencyKey,
      p_success: charge.ok,
      p_provider_ref: charge.ok ? charge.ref : "",
      p_email: input.email,
    }),
    "complete_payment",
  );
  if (!done.ok && done.error === "refund_required" && charge.ok) {
    await refundCharge(charge.ref);
  }
  return done;
}
