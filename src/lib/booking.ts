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
  | "server_error";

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
    "Your seats were no longer available when the payment finished, so the charge was refunded.",
  server_error: "Something went wrong on our side. You were not charged.",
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
