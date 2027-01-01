// Client-safe types and helpers shared by the UI and the server functions.

export const DEMO_EVENT_ID = "11111111-1111-4111-8111-111111111111";

/** [id, section, row, number, priceCents, status] — a = available, h = held, s = sold */
export type SeatTuple = [number, string, string, number, number, "a" | "h" | "s"];

export type EventInfo = {
  id: string;
  name: string;
  venue: string;
  starts_at: string;
  hold_seconds: number;
  max_seats_per_hold: number;
};

export type SeatMap = { event: EventInfo; seats: SeatTuple[] };

export type HoldSeat = {
  id: number;
  section: string;
  row_label: string;
  seat_number: number;
  price_cents: number;
};

export type HoldStatus = "active" | "paying" | "paid" | "expired" | "released";

export type HoldDetails = {
  hold_id: string;
  status: HoldStatus;
  expires_at: string;
  amount_cents: number;
  order_id: string | null;
  payment_key?: string | null;
  payment_status?: string | null;
  refunded_at?: string | null;
  seats: HoldSeat[];
};

export type BookingError =
  | "event_not_found"
  | "invalid_seat_count"
  | "seats_unavailable"
  | "hold_not_found"
  | "hold_not_active"
  | "hold_expired"
  | "payment_in_progress"
  | "payment_declined"
  | "refund_required"
  | "server_error"
  | "invalid_request"
  | "invalid_payment_attempt"
  | "payment_unknown"
  | "payment_refunded"
  | "checkout_not_authorized";

export type HoldResult =
  | { ok: true; hold_id: string; expires_at: string; amount_cents: number }
  | { ok: false; error: BookingError };

export type PayResult = { ok: true; order_id: string } | { ok: false; error: BookingError };

export const ERROR_MESSAGES: Record<BookingError, string> = {
  event_not_found: "This show could not be found.",
  invalid_seat_count: "Pick between 1 and 6 seats.",
  seats_unavailable: "Someone just took one of those seats. Pick again.",
  hold_not_found: "That hold no longer exists.",
  hold_not_active: "That hold is no longer active.",
  hold_expired: "Your hold ran out and the seats went back on sale. You were not charged.",
  payment_in_progress: "A payment for these seats is already being processed.",
  payment_declined: "The card was declined. Your seats are still held — try another card.",
  refund_required:
    "Your seats are no longer available. A refund is pending; retry to check its outcome.",
  server_error: "We could not confirm the outcome. Keep this page open and retry to recover your booking.",
  invalid_request: "That reservation request does not match the original selection.",
  invalid_payment_attempt: "That payment attempt is not valid for this hold. Refresh to recover its status.",
  payment_unknown: "The payment outcome is not yet confirmed. Retry to check the same attempt.",
  checkout_not_authorized: "That demo access code is not valid. Your seats are still held and nothing was charged.",
  payment_refunded: "The demo refund is confirmed. No seats were sold for this payment.",
};

export function formatMoney(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

export function formatCountdown(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}
