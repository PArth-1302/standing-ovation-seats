import { queryOptions, useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { BookingTicket } from "@/components/booking-ticket";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ERROR_MESSAGES,
  formatCountdown,
  formatMoney,
  type HoldDetails,
  type SeatTuple,
} from "@/lib/booking";
import { getHold, getHoldByRequest, getSeatMap, holdSeats, payForHold, releaseHold } from "@/lib/booking.functions";
import { cn } from "@/lib/utils";

const HOLD_STORAGE_KEY = "seat-hold-id";
const REQUEST_STORAGE_KEY = "seat-request-id";
const TICKET_STORAGE_KEY = "confirmed-ticket-hold-id";

const seatMapQuery = queryOptions({
  queryKey: ["seat-map"],
  queryFn: () => getSeatMap(),
  refetchInterval: 3000,
  // Keep the server-rendered snapshot for hydration; the interval still supplies live updates.
  refetchOnMount: false,
  staleTime: 1000,
});

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Neon Tides at Harbour Arena — Book your seats" },
      {
        name: "description",
        content:
          "See which seats are free for Neon Tides at Harbour Arena, hold them while you pay, and book them.",
      },
      { property: "og:title", content: "Neon Tides at Harbour Arena — Book your seats" },
      {
        property: "og:description",
        content: "Live seat map. Hold seats for five minutes while you pay. No seat is sold twice.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(seatMapQuery),
  component: BookingPage,
  errorComponent: BookingError,
  notFoundComponent: () => <p className="p-8 text-center">Show not found.</p>,
});

function BookingError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  console.error(error);
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 p-8 text-center">
      <p className="text-lg">The seat map did not load.</p>
      <Button
        onClick={() => {
          void router.invalidate();
          reset();
        }}
      >
        Try again
      </Button>
    </div>
  );
}

type SeatView = "free" | "selected" | "mine" | "held" | "sold";

const SEAT_STYLES: Record<SeatView, string> = {
  free: "bg-seat-free hover:bg-seat-free-hover cursor-pointer",
  selected: "bg-primary ring-2 ring-primary/40 cursor-pointer",
  mine: "bg-success cursor-default",
  held: "bg-seat-held cursor-not-allowed opacity-80",
  sold: "bg-seat-sold cursor-not-allowed",
};

const SEAT_WORDS: Record<SeatView, string> = {
  free: "available",
  selected: "selected",
  mine: "held for you",
  held: "held by someone else",
  sold: "sold",
};

const Seat = memo(function Seat({
  seat,
  view,
  locked,
  onToggle,
}: {
  seat: SeatTuple;
  view: SeatView;
  locked: boolean;
  onToggle: (id: number) => void;
}) {
  const [id, , row, number, price] = seat;
  const clickable = !locked && (view === "free" || view === "selected");
  return (
    <button
      type="button"
      disabled={!clickable}
      aria-pressed={view === "selected"}
      aria-label={`Row ${row} seat ${number}, ${formatMoney(price)}, ${SEAT_WORDS[view]}`}
      title={`${row}${number} · ${formatMoney(price)} · ${SEAT_WORDS[view]}`}
      onClick={() => onToggle(id)}
      className={cn(
        "size-4 shrink-0 rounded-t-md rounded-b-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:size-[18px]",
        SEAT_STYLES[view],
      )}
    />
  );
});

function BookingPage() {
  const queryClient = useQueryClient();
  const { data, isRefetchError } = useSuspenseQuery(seatMapQuery);
  const { event, seats } = data;

  const [selected, setSelected] = useState<number[]>([]);
  const [hold, setHold] = useState<HoldDetails | null>(null);
  const [confirmed, setConfirmed] = useState<HoldDetails | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [email, setEmail] = useState("");
  const [card, setCard] = useState("");
  const [demoCode, setDemoCode] = useState("");
  const idempotencyKey = useRef<string | null>(null);
  const requestKey = useRef<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [recovering, setRecovering] = useState(true);

  const holdFn = useServerFn(holdSeats);
  const getHoldFn = useServerFn(getHold);
  const getRequestFn = useServerFn(getHoldByRequest);
  const releaseFn = useServerFn(releaseHold);
  const payFn = useServerFn(payForHold);

  const refreshMap = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["seat-map"] }),
    [queryClient],
  );

  const clearHold = useCallback(() => {
    setHold(null);
    idempotencyKey.current = null;
    window.localStorage.removeItem(HOLD_STORAGE_KEY);
    window.localStorage.removeItem(REQUEST_STORAGE_KEY);
    requestKey.current = null;
  }, []);

  const applyHold = useCallback((h: HoldDetails | null) => {
    if (!h) return;
    if (h.status === "paid") {
      window.localStorage.setItem(TICKET_STORAGE_KEY, h.hold_id);
      setConfirmed(h);
      clearHold();
      return;
    }
    const unresolved = h.payment_status === "pending" || (h.payment_status === "refund_required" && !h.refunded_at);
    if (h.status === "active" || h.status === "paying" || unresolved) {
      idempotencyKey.current = h.payment_status === "failed" ? null : (h.payment_key ?? idempotencyKey.current);
      window.localStorage.setItem(HOLD_STORAGE_KEY, h.hold_id);
      setHold(h); setSelected([]); setNow(Date.now());
    } else clearHold();
  }, [clearHold]);

  const recoverHold = useCallback(async () => {
    const saved = window.localStorage.getItem(HOLD_STORAGE_KEY);
    const request = window.localStorage.getItem(REQUEST_STORAGE_KEY);
    const ticket = window.localStorage.getItem(TICKET_STORAGE_KEY);
    requestKey.current = request;
    if (!saved && !request && !ticket) { setRecovering(false); return; }
    try {
      const h = saved ? await getHoldFn({ data: { holdId: saved } })
        : request ? await getRequestFn({ data: { requestKey: request } })
        : ticket ? await getHoldFn({ data: { holdId: ticket } }) : null;
      if (h) applyHold(h);
      else if (saved) clearHold();
      else if (ticket) {
        window.localStorage.removeItem(TICKET_STORAGE_KEY);
        setConfirmed(null);
      }
      setRecovering(false);
    } catch {
      toast.error("We could not recover your reservation. Reconnect or press Recover booking before choosing more seats.");
    }
  }, [getHoldFn, getRequestFn, applyHold, clearHold]);

  useEffect(() => { void recoverHold(); }, [recoverHold]);
  useEffect(() => {
    const reconnect = () => { setOffline(false); void refreshMap(); void recoverHold(); };
    const disconnect = () => setOffline(true);
    const visible = () => { if (document.visibilityState === "visible") reconnect(); };
    setOffline(!navigator.onLine);
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", disconnect);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", disconnect);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refreshMap, recoverHold]);

  const holdMutation = useMutation({
    mutationFn: async (seatIds: number[]) => {
      requestKey.current ??= crypto.randomUUID();
      window.localStorage.setItem(REQUEST_STORAGE_KEY, requestKey.current);
      const res = await holdFn({ data: { seatIds, requestKey: requestKey.current } });
      if (res.ok) window.localStorage.setItem(HOLD_STORAGE_KEY, res.hold_id);
      if (!res.ok) return { res, details: null };
      const details = await getHoldFn({ data: { holdId: res.hold_id } });
      return { res, details };
    },
    onSuccess: ({ res, details }) => {
      void refreshMap();
      if (!res.ok || !details) {
        toast.error(ERROR_MESSAGES[res.ok ? "server_error" : res.error]);
        setSelected([]);
        if (!res.ok) { window.localStorage.removeItem(REQUEST_STORAGE_KEY); requestKey.current = null; }
        return;
      }
      window.localStorage.setItem(HOLD_STORAGE_KEY, details.hold_id);
      idempotencyKey.current = details.payment_status === "failed" ? null : (details.payment_key ?? crypto.randomUUID());
      setNow(Date.now());
      setHold(details);
      setSelected([]);
    },
    onError: () => { setRecovering(true); toast.error(ERROR_MESSAGES.server_error); void recoverHold(); },
  });

  const releaseMutation = useMutation({
    mutationFn: (holdId: string) => releaseFn({ data: { holdId } }),
    onSuccess: (res) => {
      if (res.ok) clearHold();
      else { toast.error(ERROR_MESSAGES[res.error]); void recoverHold(); }
      void refreshMap();
    },
    onError: () => toast.error("Release was not confirmed. Your reservation is still recoverable; try again."),
  });

  const payMutation = useMutation({
    mutationFn: (input: { holdId: string; idempotencyKey: string; email: string; cardNumber: string; demoCode: string }) =>
      payFn({ data: input }),
    onSuccess: (res) => {
      void refreshMap();
      if (res.ok) {
        if (hold) {
          const paid = { ...hold, status: "paid" as const, order_id: res.order_id };
          window.localStorage.setItem(TICKET_STORAGE_KEY, paid.hold_id);
          setConfirmed(paid);
        }
        clearHold();
        setCard("");
        return;
      }
      toast.error(ERROR_MESSAGES[res.error]);
      if (res.error === "payment_declined") idempotencyKey.current = crypto.randomUUID();
      else if (res.error === "payment_refunded" || res.error === "hold_expired") clearHold();
      void recoverHold();
    },
    onError: () => {
      toast.error("Payment was not confirmed. Retry to recover the same attempt.");
      void recoverHold();
    },
  });

  // Countdown for the active hold.
  const expiresAt = hold ? new Date(hold.expires_at).getTime() : null;
  const paying = payMutation.isPending;
  useEffect(() => {
    if (expiresAt === null) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [expiresAt]);
  const msLeft = expiresAt === null ? 0 : expiresAt - now;
  useEffect(() => {
    if (expiresAt !== null && msLeft <= 0 && !paying && hold?.status !== "paying" && hold?.payment_status !== "pending" && hold?.payment_status !== "refund_required") {
      toast.error(ERROR_MESSAGES.hold_expired);
      clearHold();
      void refreshMap();
    }
  }, [expiresAt, msLeft, paying, hold, clearHold, refreshMap]);

  const seatById = useMemo(() => new Map(seats.map((s) => [s[0], s])), [seats]);
  const mineIds = useMemo(() => new Set((hold?.seats ?? []).map((s) => s.id)), [hold]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  // Drop picks that someone else took while we were choosing.
  useEffect(() => {
    setSelected((prev) => {
      const still = prev.filter((id) => seatById.get(id)?.[5] === "a");
      if (still.length === prev.length) return prev;
      toast.message("A seat you picked was just taken by someone else.");
      return still;
    });
  }, [seatById]);

  const maxSeats = event.max_seats_per_hold;
  const toggle = useCallback(
    (id: number) => {
      setSelected((prev) => {
        if (prev.includes(id)) return prev.filter((x) => x !== id);
        if (prev.length >= maxSeats) {
          toast.message(`You can hold up to ${maxSeats} seats at a time.`);
          return prev;
        }
        return [...prev, id];
      });
    },
    [maxSeats],
  );

  const rows = useMemo(() => {
    const out: { row: string; section: string; seats: SeatTuple[] }[] = [];
    for (const s of seats) {
      const last = out[out.length - 1];
      if (last && last.row === s[2]) last.seats.push(s);
      else out.push({ row: s[2], section: s[1], seats: [s] });
    }
    return out;
  }, [seats]);

  const counts = useMemo(() => {
    let free = 0;
    let held = 0;
    let sold = 0;
    for (const s of seats) {
      if (s[5] === "a") free++;
      else if (s[5] === "h") held++;
      else sold++;
    }
    return { free, held, sold };
  }, [seats]);

  const selectedSeats = selected
    .map((id) => seatById.get(id))
    .filter((s): s is SeatTuple => s !== undefined);
  const selectedTotal = selectedSeats.reduce((sum, s) => sum + s[4], 0);

  const onPay = (e: FormEvent) => {
    e.preventDefault();
    if (!hold) return;
    idempotencyKey.current ??= crypto.randomUUID();
    payMutation.mutate({
      holdId: hold.hold_id,
      idempotencyKey: idempotencyKey.current,
      email,
      cardNumber: card,
      demoCode: demoCode.trim(),
    });
  };

  const showDate = new Date(event.starts_at).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

  return (
    <div className="min-h-screen">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-7xl flex-wrap items-end justify-between gap-4 px-4 py-6 sm:px-6">
          <div className="min-w-0">
            <p className="font-mono text-xs tracking-widest text-primary uppercase">
              {event.venue} · {showDate}
            </p>
            <h1 className="mt-1 font-display text-3xl font-bold tracking-tight sm:text-5xl">
              {event.name}
            </h1>
          </div>
          <dl className="flex gap-6 font-mono text-sm">
            <Stat label="Free" value={counts.free} />
            <Stat label="Held" value={counts.held} />
            <Stat label="Sold" value={counts.sold} />
          </dl>
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-label="Seat map" className="min-w-0 rounded-xl border border-border bg-card">
          <div className="overflow-x-auto p-4 sm:p-6">
            <div className="mx-auto w-max">
              <div
                className="mb-8 rounded-b-[50%] border-b-2 border-primary pb-3 text-center font-mono text-xs tracking-[0.4em] text-primary uppercase"
                style={{ backgroundImage: "var(--stage-glow)" }}
              >
                Stage
              </div>
              <div className="flex flex-col gap-1.5">
                {rows.map((r, i) => {
                  const newSection = i === 0 || rows[i - 1]?.section !== r.section;
                  return (
                    <div key={r.row}>
                      {newSection && (
                        <p className={cn("mb-2 font-mono text-[11px] tracking-widest text-muted-foreground uppercase", i > 0 && "mt-5")}>
                          {r.section} · {formatMoney(r.seats[0]?.[4] ?? 0)}
                        </p>
                      )}
                      <div className="flex items-center gap-1">
                        <span className="w-5 font-mono text-[11px] text-muted-foreground">{r.row}</span>
                        {r.seats.map((s, idx) => {
                          const view: SeatView = mineIds.has(s[0])
                            ? "mine"
                            : s[5] === "s"
                              ? "sold"
                              : s[5] === "h"
                                ? "held"
                                : selectedSet.has(s[0])
                                  ? "selected"
                                  : "free";
                          return (
                            <span key={s[0]} className={cn("flex", (idx === 8 || idx === 24) && "ml-4")}>
                              <Seat seat={s} view={view} locked={hold !== null || confirmed !== null || recovering || offline} onToggle={toggle} />
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          <ul className="flex flex-wrap gap-x-5 gap-y-2 border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
            <Legend className="bg-seat-free" label="Available" />
            <Legend className="bg-primary" label="Your pick" />
            <Legend className="bg-success" label="Held for you" />
            <Legend className="bg-seat-held" label="Held by someone else" />
            <Legend className="bg-seat-sold" label="Sold" />
          </ul>
        </section>

        <aside className="lg:sticky lg:top-6 lg:self-start">
          {(offline || isRefetchError) && <p role="status" className="mb-3 text-sm text-destructive">Connection interrupted. The map may be out of date; your booking remains recoverable.</p>}
          {recovering && <Button variant="secondary" className="mb-3" onClick={() => void recoverHold()}>Recover booking</Button>}
          <div className={confirmed && !hold ? "" : "rounded-xl border border-border bg-card p-5"}>
            {hold ? (
              <form onSubmit={onPay} className="flex flex-col gap-4">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="font-display text-xl font-semibold">Seats held for you</h2>
                  <span
                    role="timer"
                    aria-label="Time left on your hold"
                    className={cn("font-mono text-2xl font-semibold tabular-nums", msLeft < 60_000 ? "text-destructive" : "text-primary")}
                  >
                    {formatCountdown(msLeft)}
                  </span>
                </div>
                {hold.status === "paying" && <p role="status" className="text-sm text-muted-foreground">Payment is unresolved. Retry to recover the same attempt; the timer is not its final outcome.</p>}
                <SeatList seats={hold.seats.map((s) => ({ key: s.id, label: `${s.section} · Row ${s.row_label} · Seat ${s.seat_number}`, price: s.price_cents }))} />
                <Total cents={hold.amount_cents} />
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="email">Email for your tickets</Label>
                  <Input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="card">Card number</Label>
                  <Input id="card" inputMode="numeric" required pattern="[0-9 \-]{12,23}" autoComplete="cc-number" value={card} onChange={(e) => setCard(e.target.value)} placeholder="4242 4242 4242 4242" className="font-mono" />
                  <p className="text-xs text-muted-foreground">
                    Demo only — no real charge. A card ending in 0002 is declined.
                  </p>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="demo-code">Demo access code</Label>
                  <Input id="demo-code" name="demo-access-code" type="text" required autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true" className="font-mono" value={demoCode} onChange={(e) => setDemoCode(e.target.value)} />
                  <p className="text-xs text-muted-foreground">
                    Provided by the organiser. Without it, demo checkout stays closed.
                  </p>
                </div>
                <Button type="submit" size="lg" disabled={paying || offline}>
                  {paying ? "Processing payment…" : `Pay ${formatMoney(hold.amount_cents)}`}
                </Button>
                <Button type="button" variant="ghost" disabled={paying || releaseMutation.isPending || hold.status === "paying" || offline} onClick={() => releaseMutation.mutate(hold.hold_id)}>
                  Release seats
                </Button>
              </form>
            ) : confirmed ? (
              <div className="flex flex-col gap-4">
                <BookingTicket event={event} booking={confirmed} />
                <Button
                  variant="secondary"
                  onClick={() => {
                    window.localStorage.removeItem(TICKET_STORAGE_KEY);
                    setConfirmed(null);
                  }}
                >
                  Book more seats
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <h2 className="font-display text-xl font-semibold">Your seats</h2>
                {selectedSeats.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    Pick up to {maxSeats} seats on the map. We hold them for{" "}
                    {Math.round(event.hold_seconds / 60)} minutes while you pay.
                  </p>
                ) : (
                  <>
                    <SeatList seats={selectedSeats.map((s) => ({ key: s[0], label: `${s[1]} · Row ${s[2]} · Seat ${s[3]}`, price: s[4] }))} />
                    <Total cents={selectedTotal} />
                  </>
                )}
                <Button size="lg" disabled={selectedSeats.length === 0 || holdMutation.isPending || recovering || offline} onClick={() => holdMutation.mutate(selected)}>
                  {holdMutation.isPending
                    ? "Holding…"
                    : selectedSeats.length === 0
                      ? "Hold seats"
                      : `Hold ${selectedSeats.length} ${selectedSeats.length === 1 ? "seat" : "seats"}`}
                </Button>
              </div>
            )}
          </div>
          <p className="mt-3 px-1 text-xs text-muted-foreground">
            The map refreshes every few seconds. Open this page in two windows to watch seats change.
          </p>
        </aside>
      </main>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt className="text-[11px] tracking-widest text-muted-foreground uppercase">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function Legend({ className, label }: { className: string; label: string }) {
  return (
    <li className="flex items-center gap-2">
      <span className={cn("size-3 rounded-t-sm rounded-b-xs", className)} />
      {label}
    </li>
  );
}

function SeatList({ seats }: { seats: { key: number; label: string; price: number }[] }) {
  return (
    <ul className="divide-y divide-border text-sm">
      {seats.map((s) => (
        <li key={s.key} className="flex justify-between gap-3 py-2">
          <span className="min-w-0">{s.label}</span>
          <span className="shrink-0 font-mono tabular-nums">{formatMoney(s.price)}</span>
        </li>
      ))}
    </ul>
  );
}

function Total({ cents, label = "Total" }: { cents: number; label?: string }) {
  return (
    <div className="flex items-baseline justify-between border-t border-border pt-3">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="font-display text-2xl font-semibold tabular-nums">{formatMoney(cents)}</span>
    </div>
  );
}
