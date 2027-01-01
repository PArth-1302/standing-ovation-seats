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

export async function fetchHoldByRequest(requestKey: string): Promise<HoldDetails | null> {
  return unwrap<HoldDetails | null>(await supabaseAdmin.rpc("get_hold_by_request", { p_request: requestKey }), "get_hold_by_request");
}

export async function holdSeatsInDb(eventId: string, seatIds: number[], requestKey?: string): Promise<HoldResult> {
  return unwrap<HoldResult>(
    requestKey
      ? await supabaseAdmin.rpc("hold_seats_retry", { p_event: eventId, p_seat_ids: seatIds, p_request_key: requestKey })
      : await supabaseAdmin.rpc("hold_seats", { p_event: eventId, p_seat_ids: seatIds }),
    "hold_seats",
  );
}

export async function releaseHoldInDb(holdId: string): Promise<{ ok: true } | { ok: false; error: BookingError }> {
  return unwrap<{ ok: true } | { ok: false; error: BookingError }>(await supabaseAdmin.rpc("release_hold", { p_hold: holdId }), "release_hold");
}

// Demo gateway outcomes are durable database records, not process-local promises.
export type ChargeResult = { ok: true; ref: string } | { ok: false; error: BookingError };
export type PaymentInput = { holdId: string; idempotencyKey: string; cardNumber: string; email: string; demoCode: string };
export interface PaymentGateway {
  charge(input: PaymentInput & { amountCents: number }): Promise<ChargeResult>;
  refund(ref: string): Promise<{ ok: boolean; ref?: string }>;
}
const demoGateway: PaymentGateway = {
  async charge(input) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return unwrap<ChargeResult>(await supabaseAdmin.rpc("demo_charge", {
      p_hold: input.holdId, p_key: input.idempotencyKey,
      p_declined: input.cardNumber.endsWith("0002"),
    }), "demo_charge");
  },
  async refund(ref) { return { ok: true, ref: `mock_rf_${ref}` }; },
};

/** Spaces, line breaks and invisible characters picked up by copy-paste never count; letter case does. */
const normalizeCode = (value: string) => value.normalize("NFKC").replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, "");

/**
 * The demo gateway takes no real money, so a card number proves nothing. Only a
 * caller who presents the server-held DEMO_CHECKOUT_CODE may use it; with no code
 * configured, demo checkout is closed.
 */
export function demoCheckoutAuthorized(input: string): boolean {
  const expected = normalizeCode(process.env["DEMO_CHECKOUT_CODE"] ?? "");
  const code = normalizeCode(input);
  if (expected.length < 12 || code.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ code.charCodeAt(i);
  return diff === 0;
}

type Attempt = { status: string; gateway_status: string; provider_ref: string | null; refunded_at: string | null; amount_cents: number };
async function recoverRefund(input: PaymentInput, gateway: PaymentGateway): Promise<PayResult> {
  const attempt = unwrap<Attempt | null>(await supabaseAdmin.rpc("get_payment_attempt", {
    p_hold: input.holdId, p_key: input.idempotencyKey,
  }), "get_payment_attempt");
  if (attempt?.refunded_at) return { ok: false, error: "payment_refunded" };
  if (!attempt?.provider_ref || attempt.status !== "refund_required") return { ok: false, error: "refund_required" };
  try {
    const refund = await gateway.refund(attempt.provider_ref);
    if (!refund.ok || !refund.ref) return { ok: false, error: "refund_required" };
    return unwrap<PayResult>(await supabaseAdmin.rpc("confirm_demo_refund", {
      p_hold: input.holdId, p_key: input.idempotencyKey, p_ref: refund.ref,
    }), "confirm_demo_refund");
  } catch { return { ok: false, error: "refund_required" }; }
}

/** Prepare once, recover the same durable charge, then atomically sell or refund. */
export async function payForHoldFlow(input: PaymentInput, gateway: PaymentGateway = demoGateway): Promise<PayResult> {
  // Checked before anything changes, so an unauthorised caller cannot move a hold into payment.
  if (gateway === demoGateway && !demoCheckoutAuthorized(input.demoCode)) return { ok: false, error: "checkout_not_authorized" };
  type Begin = RpcResult<{ ok: true; already_paid: boolean; order_id?: string; amount_cents: number; gateway_status: string; provider_ref?: string | null }>;
  const begin = unwrap<Begin>(await supabaseAdmin.rpc("begin_payment", {
    p_hold: input.holdId, p_idempotency_key: input.idempotencyKey,
  }), "begin_payment");
  if (!begin.ok) return begin.error === "refund_required" ? recoverRefund(input, gateway) : begin;
  if (begin.already_paid && begin.order_id) return { ok: true, order_id: begin.order_id };
  if (!Number.isSafeInteger(begin.amount_cents) || begin.amount_cents <= 0) throw new Error("Invalid payment amount");
  let charge: ChargeResult;
  try {
    charge = begin.gateway_status === "succeeded" && begin.provider_ref
      ? { ok: true, ref: begin.provider_ref }
      : await gateway.charge({ ...input, amountCents: begin.amount_cents });
  } catch {
    await supabaseAdmin.rpc("record_payment_unknown", { p_hold: input.holdId, p_key: input.idempotencyKey });
    return { ok: false, error: "payment_unknown" };
  }
  if (!charge.ok && charge.error !== "payment_declined") return charge;
  const done = unwrap<PayResult>(await supabaseAdmin.rpc("complete_payment", {
    p_hold: input.holdId, p_idempotency_key: input.idempotencyKey,
    p_success: charge.ok, p_provider_ref: charge.ok ? charge.ref : "", p_email: input.email,
  }), "complete_payment");
  return !done.ok && done.error === "refund_required" ? recoverRefund(input, gateway) : done;
}
