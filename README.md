# Concert Seat Booking

A booking service for big concerts: people see which seats are free, hold seats for a few
minutes, and pay for them. Holds expire on their own, many people can go for the same seat at
the same moment, and **every seat is sold to at most one person — nobody pays for a seat they
do not get.**

- [Design note: 50,000 seats, 500,000 people in ten minutes](#design-note)
- [What is built](#what-is-built)
- [How it stays correct](#how-it-stays-correct)
- [Code map](#code-map)
- [Running and testing](#running-and-testing)
- [Trade-offs and what comes next](#trade-offs-and-what-comes-next)

## Design note

How I would build this for a show with 50,000 seats and 500,000 people trying to book in the
first ten minutes:

1. **Put a waiting room in front of everything.** 500k arrivals for 50k seats means 90% of
   people cannot win, so the job at the edge is to shed and order load, not serve it. A CDN-level
   queue hands out signed, short-lived admission tokens at a rate the booking core is tested for
   (for example 2–3k people per second), with per-account and per-device limits and bot checks.
   The core never sees the stampede, only a steady stream.
2. **One small, strongly consistent source of truth for seats.** 50,000 rows is tiny; the hard
   part is contention, not volume. Each seat is one row, and every claim is a conditional atomic
   write ("take it only if it is free or its hold has lapsed") inside one transaction, locking rows
   in a fixed order. That is exactly what this project does in Postgres. At higher rates the same
   compare-and-set moves to an in-memory store (Redis + Lua, one shard per event or section) as the
   hold fast path, with Postgres remaining the durable ledger of what was sold.
3. **Serve the seat map from a cache, never from the write path.** Reads outnumber writes by
   orders of magnitude. Publish a per-section availability snapshot about once a second to the CDN
   and push deltas over SSE/WebSocket. A map that is a second stale is fine because the map is only
   a hint — the hold request is the arbiter and fails fast if the seat is gone. Offer "best
   available" allocation so people are spread across seats instead of all clicking row A.
4. **Holds expire by time, not by timers.** A hold is valid only while `held_until > now()`;
   every read and write checks that, so an expired hold is free the instant it lapses even if no
   background job ever runs. A sweeper only tidies up and emits events. Cap seats per hold and
   holds per person so inventory cannot be parked.
5. **Payment is a two-step commit with a safety net.** (a) Lock the hold into a `paying` state
   and extend it so it cannot expire mid-charge; (b) charge through the provider with an
   idempotency key; (c) in one transaction mark seats sold and write the order. Provider webhooks
   and a reconciler close every gap: a charge that has no seats is refunded automatically, and a
   repeated request returns the same order. Tickets and emails go out through an outbox, off the
   hot path.
6. **Prove it and watch it.** Load-test the on-sale at several times the expected peak, keep a
   continuous invariant check (`sold seats == seats on orders`, zero seats with two owners,
   zero captured payments without an order), and alert on hold success rate, queue depth and
   payment latency. Degrade in a planned order: slow admission first, then drop the live map
   updates; the write path is the last thing to be touched.

## What is built

A working core, live on a demo show of 640 seats in three price tiers.

| Capability | Behaviour |
| --- | --- |
| See free seats | Seat map with free / held / sold, refreshed every 3 seconds |
| Hold seats | Up to 6 seats, all-or-nothing, held for 5 minutes with a live countdown |
| Pay | Demo payment (no real charge). A card ending in `0002` is declined so the failure path can be tried |
| Expiry | Unpaid holds lapse on their own and the seats go back on sale |
| Release | A buyer can hand seats back early |
| Survives a reload | The hold is picked up again after a page refresh |

There are no accounts: the hold id is an unguessable UUID given only to the person who made the
hold, and it is the proof that they may pay for or release those seats.

## How it stays correct

All booking state lives in the database, and every state change is **one SQL function = one
transaction**. The browser has no direct access to any table; it talks to server functions, which
call those SQL functions.

```text
            hold_seats                 begin_payment              complete_payment(success)
 available ───────────► held(active) ───────────────► held(paying) ───────────────────────► sold
     ▲                      │  ▲                          │
     │  release / expiry    │  └──── payment declined ────┘
     └──────────────────────┘
```

| Risk | Guard |
| --- | --- |
| Two people hold the same seat | `hold_seats` locks the requested rows (`SELECT … FOR UPDATE`, ordered by id) with the condition *free or hold lapsed*. The loser waits for the lock, the condition is re-checked against the winner's committed row, and it drops out. If fewer rows come back than were asked for, nothing is held. |
| Deadlocks between overlapping multi-seat requests | Rows are always locked in ascending id order. |
| Hold never released because a job died | Expiry is a timestamp comparison made on every read and write. No timer is needed for correctness. |
| Hold expires while the card is being charged | `begin_payment` moves the hold to `paying` and extends it by a grace period before the charge starts. An already-expired hold is refused **before** any charge. |
| Double click / retry pays twice | The hold row is locked during each step; a paid hold returns its existing order. Orders are unique per hold, and each payment attempt carries an idempotency key. |
| Money taken but seats gone (e.g. the server stalled past the grace period) | `complete_payment` only sells if the hold still owns every seat; otherwise it records `refund_required` and the charge is refunded. |
| A sold seat is changed later | A database trigger rejects any update to a sold seat, and a constraint requires every sold seat to have an order. |

## Code map

| Path | What it holds |
| --- | --- |
| `drizzle/migrations/0000_seat_booking_core.sql` | Tables, constraints, the sold-is-final trigger and the SQL functions `get_seat_map`, `hold_seats`, `get_hold`, `release_hold`, `begin_payment`, `complete_payment`, plus the demo seats |
| `src/lib/booking.server.ts` | Server-only calls into those functions, the demo payment gateway and the pay flow |
| `src/lib/booking.functions.ts` | The server API the page calls: `getSeatMap`, `getHold`, `holdSeats`, `releaseHold`, `payForHold` (inputs validated with zod) |
| `src/lib/booking.ts` | Shared types, messages and formatting |
| `src/routes/index.tsx` | The booking page: seat map, hold countdown, payment, confirmation |
| `src/test/booking.integration.test.ts` | Concurrency and rule tests against the real database |

Stack: TanStack Start (React 19, server functions), Postgres, Tailwind CSS.

## Running and testing

```bash
bun install
bun run dev          # http://localhost:8080
bunx vitest run      # runs the rule tests below
```

The app needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on the server (set automatically on
Lovable; the tests skip themselves when they are missing). The tests create a throwaway show,
run against the real database so real row locks are exercised, and clean up after themselves:

- 40 simultaneous requests for one seat → exactly one wins
- overlapping multi-seat requests never end up sharing a seat
- an expired hold puts the seat back on sale and can no longer be paid
- confirming a payment five times at once produces one order
- a declined card keeps the hold so the buyer can retry
- a charge that lands after the seats were lost is flagged for refund and sells nothing

To try it by hand: open the page in two windows, pick the same seat in both and press
**Hold** — one window gets the seat, the other is told it was just taken.

## Trade-offs and what comes next

- **Demo payment gateway.** `chargeCard` and `refundCharge` in `booking.server.ts` stand in for a
  real provider; the flow around them (idempotency key, two-step commit, refund path) is the real
  shape. Next: a real provider plus its webhooks and a reconciler for charges whose outcome is
  unknown.
- **Polling, not push.** The map polls every 3 seconds, which is fine for a demo and wrong for
  500k viewers — see design note point 3.
- **No accounts, queue or rate limiting.** Deliberately left out of the core; they sit in front of
  it (design note point 1) and do not change the booking logic.
- **Lazy expiry only.** Lapsed holds are treated as free immediately, but their rows are only
  tidied when touched. A scheduled sweeper would keep the tables clean and feed analytics.
- **One show.** The schema supports many events; the page shows the seeded demo show.
