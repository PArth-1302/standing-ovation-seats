import { QRCodeSVG } from "qrcode.react";
import { CheckCircle2, MapPin, CalendarDays } from "lucide-react";
import { formatMoney, type EventInfo, type HoldDetails } from "@/lib/booking";

/** A display-only demo pass. The QR contains a reference, not an admission credential. */
export function BookingTicket({ event, booking }: { event: EventInfo; booking: HoldDetails }) {
  const date = new Date(event.starts_at);
  const showDate = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const showTime = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  return (
    <section aria-label="Confirmed concert ticket" className="overflow-hidden rounded-xl border border-primary/30 bg-card">
      <div className="bg-primary/10 px-5 py-5">
        <p role="status" className="flex items-center gap-2 text-sm font-medium text-success"><CheckCircle2 className="size-4" aria-hidden="true" /> Booking confirmed</p>
        <h2 className="mt-3 font-display text-3xl font-bold tracking-tight">You're going.</h2>
        <p className="mt-1 text-sm text-muted-foreground">Your seats are booked. Keep this confirmation.</p>
      </div>
      <div className="px-5 py-5">
        <p className="font-mono text-[10px] tracking-[0.25em] text-primary uppercase">Concert ticket · Demo pass</p>
        <h3 className="mt-2 font-display text-xl leading-tight font-semibold">{event.name}</h3>
        <div className="mt-4 space-y-2 text-sm text-muted-foreground">
          <p className="flex items-start gap-2"><MapPin className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span>{event.venue}</span></p>
          <p className="flex items-start gap-2"><CalendarDays className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span>{showDate}<br />{showTime} UTC</span></p>
        </div>
        <p className="mt-5 mb-2 font-mono text-[10px] tracking-widest text-muted-foreground uppercase">Reserved seats · {booking.seats.length}</p>
        <ul className="space-y-2">
          {booking.seats.map((seat) => (
            <li key={seat.id} className="rounded-lg border border-border bg-secondary/50 p-3">
              <p className="text-xs text-muted-foreground">{seat.section}</p>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="font-display text-lg font-semibold">Row {seat.row_label} <span className="mx-1 text-muted-foreground">/</span> Seat {seat.seat_number}</span>
                <span className="font-mono text-xs">{formatMoney(seat.price_cents)}</span>
              </div>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex items-baseline justify-between gap-3"><span className="text-xs text-muted-foreground">Demo payment confirmed</span><span className="font-display text-xl font-semibold">{formatMoney(booking.amount_cents)}</span></div>
      </div>
      <div className="relative border-t border-dashed border-primary/30 px-5 py-5 text-center">
        <span aria-hidden="true" className="absolute -top-2 -left-2 size-4 rounded-full border border-primary/30 bg-background" />
        <span aria-hidden="true" className="absolute -top-2 -right-2 size-4 rounded-full border border-primary/30 bg-background" />
        {booking.order_id && <div className="mx-auto w-fit rounded-lg bg-ticket-paper p-3"><QRCodeSVG value={`DEMO BOOKING REFERENCE\n${booking.order_id}`} size={132} level="M" marginSize={4} bgColor="var(--ticket-paper)" fgColor="var(--ticket-ink)" title="Demo booking reference QR code" /></div>}
        <p className="mt-3 font-mono text-[10px] tracking-widest text-muted-foreground uppercase">Order reference</p>
        <p className="mt-1 font-mono text-[11px] break-all">{booking.order_id ?? "Reference unavailable"}</p>
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Demo only — not valid for venue admission.<br />QR contains your order reference, not entry verification.</p>
      </div>
    </section>
  );
}
