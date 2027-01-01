# Concert Seat Booking

A booking service for big concerts: people see which seats are free, hold seats for a few
minutes, and pay for them. Holds expire on their own, many people can go for the same seat at
the same moment, and **every seat is sold to at most one person — nobody pays for a seat they
do not get.**

- [Design note: 50,000 seats, 500,000 people in ten minutes](#design-note)
- [What is built](#what-is-built)
- [Demo testing and credentials](#demo-testing-and-credentials)
- [How it stays correct](#how-it-stays-correct)
- [Code map](#code-map)
- [Running and testing](#running-and-testing)
- [Reliability architecture](#reliability-architecture)
- [Verification results](#verification-results)
- [GitHub sync and latest audit](#github-sync-and-latest-audit)
- [Trade-offs and what comes next](#trade-offs-and-what-comes-next)

## Design note

How I would build this for a show with 50,000 seats and 500,000 people trying to book in the
first ten minutes. This is a design target, not a measured capacity claim; the admission rate below is illustrative:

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
| Pay | Demo payment (no real charge), open only to people holding the demo access code. A card ending in `0002` is declined so the failure path can be tried |
| Expiry | Unpaid holds lapse on their own and the seats go back on sale |
| Release | A buyer can hand seats back early |
| Survives a reload | Hold, payment state and the latest confirmed ticket are recovered from Lovable Cloud |
| Lost responses | Reservation request keys recover the same hold; payment retries recover the same attempt |
| Refunds | Durable demo refund obligation and confirmation records |
| Confirmation ticket | Successful bookings show event details, booked seats, demo total, order reference and a locally generated QR code; the ticket stays available after refresh until **Book more seats** |
| Connection failures | Keep the last map and reservation; recover on reconnect or retry |

There are no accounts: the hold id is an unguessable UUID given only to the person who made the
hold, and it is the proof that they may pay for or release those seats.

The confirmation ticket is a **demo display, not a venue admission pass**. Its QR encodes
`DEMO BOOKING REFERENCE` followed by the order ID; it contains no hold capability, access
code or buyer email. It does not verify payment, validate admission or prevent reuse.
No external QR service receives booking data. The browser stores the paid hold reference so the
same device can restore the ticket after a refresh; **Book more seats** removes that saved reference.
There is no separate ticket lookup page.

Ticket UI verification: browser checks passed at 1280×1800 and 390×844 using a simulated
paid-booking recovery response with two seats. Checked seat details, order reference,
QR rendering and return to seat selection. The routing regression test passed. This
check did not make a new payment or test QR scanning with a physical device.

Successful checkout verification (2027-01-01): completed an authorised demo payment
for Upper Bowl, Row T, Seat 30 ($75). The ticket displayed the correct seat and order
`1cc10fa9-0cf8-4e8c-8b03-a512c3d3e3bb`; the saved seat was confirmed sold against that
order. Recovered the actual paid booking and checked its ticket at desktop and phone
sizes. Decoded the rendered QR locally and confirmed it contains that same order ID.
No real money was charged; the test seat remains sold. Physical-device scanning was
not tested.

Ticket persistence verification (2027-01-01): restored the real paid booking above from its
saved browser reference, then confirmed the seat details, order ID and QR remained visible
after repeated refreshes. Seat buttons were disabled while the ticket was shown; **Book more
seats** dismissed it and re-enabled selection, and the dismissal survived another refresh.
The recovered ticket and QR also rendered at 390×844. This check made no new payment.

## Demo testing and credentials

Open [the demo](https://standing-ovation-seats.lovable.app). **No username, password,
sign-up, or administrator account is required.** The booking page is account-free.

| Field | Demo value |
| --- | --- |
| Email for your tickets | `buyer@example.com` (example only; any valid email format is accepted) |
| Card number — successful demo payment | `4242 4242 4242 4242` |
| Card number — declined demo payment | `4000 0000 0000 0002` |
| Demo access code | Set by the project owner as the server secret `DEMO_CHECKOUT_CODE` (at least 12 characters) and shared privately. It is deliberately not written in this repository |
| Expiry date / CVV | Not requested by this demo |

These are **simulated payment inputs, not real credentials or a payment provider's
sandbox connection**. No money is charged and no ticket email is delivered. Do not
enter real card details. The server accepts 12–19 digits after removing spaces and
hyphens; numbers ending in `0002` simulate a decline and other accepted numbers simulate
success. A successful demo booking marks seats sold in the shared demo inventory;
reloading does not undo it, so use only the seats needed for testing.

Because a made-up card number proves nothing, the server refuses demo checkout unless the
request carries the access code, and checks it before the hold or any payment record changes.
With no code configured, checkout is closed and no seat can be marked sold.

### Manual test walkthrough

1. **Successful booking:** pick one available seat, hold it, enter the example email
   and successful card above, then pay. Check for “You're going.” and an order ID.
2. **Decline and retry:** hold a different available seat and pay with the declined
   card. Check that the hold remains, then retry with the successful card before expiry.
3. **Hold expiration:** hold a seat without starting payment and let the five-minute
   countdown expire. Check that the seat becomes available again. Starting payment can
   extend the deadline, so do not use checkout for this scenario.
4. **Manual release:** hold a seat and choose **Release seats** before starting payment.
   Check that it becomes available again.
5. **Reload and connection recovery:** reload while a hold is active to check recovery
   in the same browser. For an offline test, disconnect after holding a seat, check the
   connection warning and disabled payment control, then reconnect before expiry and
   check that the booking recovers. Use **Recover booking** if shown.

For contention testing, use two independent browser profiles or one normal window
and one private window. Select the same free seat in both before either holds it,
then submit both holds: only one should succeed. Two normal tabs share the saved
booking identifiers and are not independent buyers.

Hold and request identifiers are saved in browser local storage so the same browser
can recover a booking; they are not login credentials. Keep them private. Clearing
browser storage removes that browser's recovery information, not the stored booking
or a completed sale. These steps are a manual testing guide, not a new verification run;
previously recorded checks appear under [Verification results](#verification-results).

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
| Two people hold the same seat | `hold_seats` locks requested event seats in ascending ID order, then checks eligibility using a fresh database clock after lock waits. The entire selection must be available or expired; otherwise no seat is changed. |
| Deadlocks between overlapping multi-seat requests | Rows are always locked in ascending id order. |
| Hold never released because a job died | Expiry is a timestamp comparison made on every read and write. No timer is needed for correctness. |
| Hold expires while the card is being charged | `begin_payment` moves the hold to `paying` and extends it by a grace period before the charge starts. An already-expired hold is refused **before** any charge. |
| Double click / retry pays twice | The hold row is locked during each step; a paid hold returns its existing order. Orders are unique per hold, and each payment attempt carries an idempotency key. |
| Money taken but seats gone (e.g. the server stalled past the grace period) | `complete_payment` only sells if the hold still owns every seat; otherwise it records `refund_required`. The server attempts the demo refund and stores its reference and confirmation time; a failed refund stays pending. |
| A sold seat is changed later | A database trigger rejects any update to a sold seat, and a constraint requires every sold seat to have an order. |

## Code map

| Path | What it holds |
| --- | --- |
| `drizzle/migrations/0000_seat_booking_core.sql` | Tables, constraints, the sold-is-final trigger and the SQL functions `get_seat_map`, `hold_seats`, `get_hold`, `release_hold`, `begin_payment`, `complete_payment`, plus the demo seats |
| `drizzle/migrations/0001_booking_reliability.sql` | Locking, attempt identity, retry-safe holds, demo charge/refund fields, and revoked visitor privileges |
| `drizzle/migrations/0002_reservation_capability_recovery.sql` | Server-only request-capability recovery lookup |
| `drizzle/migrations/0003_expired_payment_recovery.sql` | Historical expiry/charge validation patch, superseded by explicit definitions in 0004 |
| `drizzle/migrations/0004_explicit_payment_function_definitions.sql` | Full final preparation/completion definitions; no dependency on patch text formatting |
| `src/lib/booking.server.ts` | Server-only calls into those functions, the demo payment gateway and the pay flow |
| `src/lib/booking.functions.ts` | The server API the page calls: `getSeatMap`, `getHold`, `getHoldByRequest`, `holdSeats`, `releaseHold`, `payForHold` (inputs validated with zod) |
| `src/lib/booking.ts` | Shared types, messages and formatting |
| `src/routes/index.tsx` | The booking page: seat map, hold countdown, payment, confirmation |
| `src/test/booking.integration.test.ts` | Concurrency and rule tests against the real database |

Stack: TanStack Start (React 19, server functions), Postgres, Tailwind CSS.

## Running and testing

```bash
bun install
bun run dev          # http://localhost:8080
bun run test --maxWorkers=2  # real-database rule tests and routing test
```

The app needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on the server (set automatically on
Lovable; the tests skip themselves when they are missing). The permission test also requires the
server publishable key. Do not copy private credentials into browser code or commit them. The tests create a throwaway show,
run against the real database so real row locks are exercised, and clean up after themselves:

- 40 simultaneous requests for one seat → exactly one wins
- overlapping multi-seat requests never end up sharing a seat
- an expired hold puts the seat back on sale and can no longer be paid
- confirming a payment five times at once produces one order
- a declined card keeps the hold so the buyer can retry
- a charge that lands after the seats were lost is flagged for refund and sells nothing
- five-minute holds, invalid counts/TTLs, and concurrent request-key retries
- cross-hold key reuse, completion without preparation or without a recorded charge, and reference mismatches
- stale declines, terminal outcome replay, release idempotency and release during payment
- repeated simultaneous finalization/reclaim requests with both seats already elapsed, plus completion before expiry
- persisted charge recovery after a lost response, unknown outcomes, refund failure/retry, and abandoned uncharged expiry
- denied anonymous table reads/writes and direct booking RPCs

The repeated remote-database race test has a 30-second deadline for its multiple network
round trips. It does not sleep to force a guessed interleaving. Tests explicitly set expired
timestamps for the boundary scenarios; the separate one-second TTL case checks natural expiry.

To try it by hand: open the page in two windows, pick the same seat in both and press
**Hold** — one window gets the seat, the other is told it was just taken.

## Reliability architecture

```text
Browser (opaque hold/request capabilities; no direct booking-table access)
   │ validated server functions + CSRF protection
   ▼
booking.server.ts (only privileged booking orchestration)
   │ RPC, one transaction per state change
   ▼
PostgreSQL: holds → payment attempt → ordered seat locks → atomic order/sale
   │
   └─ durable demo charge → finalize or refund-required → confirmed demo refund
```

### Locking and expiry

- Existing-hold mutations lock the hold first, then the relevant payment attempt if needed,
  then its seats in ascending ID order. A key-scoped transaction advisory lock prevents
  cross-hold payment-key collisions.
- New reservations lock seats in ascending ID order and create a new hold; reclaiming a seat
  never subsequently locks the old hold. This avoids reversing the hold-before-seat order.
- Reservation request keys also use transaction advisory locks, so concurrent retries create
  one hold. A reused key with a different event/selection is rejected.
- Writes use `clock_timestamp()` after waiting for seat locks. Normal holds last 300 seconds;
  payment preparation preserves the existing deadline or extends it to at least two more minutes.
- Reads derive effective expiry. Stored elapsed statuses may remain until touched. No recurring
  cleanup job is required for immediate seat reclaimability.
- Finalization locks seats before checking ownership and expiry, and verifies the updated count.
  Order insertion, all seat sales, hold completion and payment completion share one transaction.

### Durable payment and recovery

`payments.status` records pending, failed, succeeded, or refund-required. `gateway_status`
separates a definite gateway result from an unknown response. `provider_ref` is the durable
charge identity; `refund_ref` and `refunded_at` record confirmed demo refunds without changing
historical enum/check definitions. A failed refund leaves the obligation intact.

The current hold's `payment_key` binds the authorized attempt. Cross-hold keys cannot be reused;
a stale decline cannot reopen a newer attempt; terminal callbacks return their prior outcome.
Successful completion requires a previously persisted successful demo charge with a matching
reference. Amounts come from the database, never from a browser-supplied price.

The default demo gateway persists its result transactionally and returns the same result for
retries. It does not save card numbers. The injected gateway interface lets real-database tests
simulate delayed results, lost responses, and refund failures without process-global state.

The browser stores only opaque hold/request capabilities. It saves a returned hold ID before
fetching details and recovers attempt identity from the database. Failed release requests keep
the reservation. An unresolved payment is not discarded by a stale browser countdown.

### Security boundary

All booking tables have RLS enabled, no visitor policies, and explicit removal of direct
`anon`/`authenticated` table and seat-sequence privileges. Booking RPCs are invoker functions
restricted to the server service role; no browser table access was added for Realtime.

The hold/request UUIDs are bearer capabilities, not account identity. Anyone who obtains one
can operate that booking. The seat-map response contains neither hold IDs nor order/customer
records. Keep these capabilities private; an account-bound ownership model is a separate change.

### Performance and Realtime decision

The measured 640-seat ordered lookup used an index scan and took 0.248 ms execution time
(0.509 ms planning) on the audit database. This is one small-data sample, not a load-test result.
The seat-map JSON aggregate took 2.095 ms execution (0.468 ms planning) in a separate
640-seat sample. The read-only inspection role cannot execute privileged booking RPCs, so
this query measured the underlying aggregate, not full server request latency.
Existing indexes cover event filters, hold/order foreign keys, and unique payment keys; no
speculative duplicate indexes were added. No end-to-end latency improvement is claimed.

Polling remains every three seconds. Direct row-change subscriptions would need browser row
visibility, which this app intentionally denies; expiry alone also emits no change. A later
secure notification design must preserve this boundary, coalesce bursts, recover missed
notifications on reconnect, and still refresh effective timestamp-based availability.

## Verification results

Checked on **2027-01-01 UTC**, after applying migrations 0001–0004:

| Check | Actual result |
| --- | --- |
| `bun run test --maxWorkers=2` | **23 passed, 0 failed, 0 skipped**, 2 test files; 61.41 seconds |
| Booking integration suite | 21 real-database tests, 62.76 seconds |
| Original concurrency test | Exactly one winner from 40 simultaneous requests |
| Repeated elapsed-seat finalization/reclaim | Eight two-seat races; no order for the expired attempt and both seats belong to the new hold |
| Browser check at 1280×1800, two independent contexts | One contention winner; release visible in other tab; lost hold response recovery; hold reload; failed release retention/retry; offline/reconnect; decline/reload; lost successful payment response recovered as one confirmed booking |
| Separate processing reload browser check | Reload during “Processing payment…” recovered the hold or completed order and confirmed booking |
| Final live invariant query | 0 sold-seat mismatches, 0 order seat-count mismatches, 0 successful payments without matching orders, 0 orders without matching payment |
| Fixture cleanup | 0 remaining events with the test venue |
| Privilege inspection | Both visitor roles lack all booking-table privileges and booking RPC execution; service role retains RPC access |
| Latest application check | Build OK |
| Basic security recheck | No issues reported by basic checks |
| Independent code review | One high migration-portability finding; corrected by full function definitions in 0004 |

The first full test run had one timeout in the eight-iteration remote race case, not an
assertion failure. Its explicit 30-second deadline covers the real network round trips;
the final run completed it in 21.05 seconds without reducing assertions or iterations.
Browser tests intentionally interrupted three requests; those expected network failures
were excluded by exact request URL. No unexpected page or same-origin network errors occurred.

The deep scan examined the pre-change revision. It reported the mock checkout as allowing
unpaid demo orders, plus direct-table-write and hold-exposure concerns. Demo checkout is an
intentional non-production limitation and remains. Live permission queries and anonymous API
tests deny direct table access; RLS already blocked rows before this pass, and privileges
are now explicitly revoked. The capability model remains: a leaked private hold ID grants
booking authority. Deep findings have not been silently ignored or claimed as rescanned/fixed.
No real-money, mass-traffic, deterministic lock-pause interleaving, or authenticated-session
browser security test was performed; authenticated grants were inspected in the database.


## GitHub sync and latest audit

The demo testing guide is saved in commit `17b4d54`. To connect or confirm the code
repository, open **Project settings → Git** in Lovable. Connecting creates a new
private repository; subsequent Lovable commits reach the synced branch through
two-way sync. Check that branch on GitHub for the latest commit. The agent cannot
connect a repository or inspect Git sync status, so a local commit is not proof
that GitHub received it. Git sync does not publish the app or apply database migrations.

Audit started on **2027-01-01 UTC** against the revision containing the demo guide:

- Basic security scan: no issues found by the completed basic checks; this is not
  a clean bill of health for the application.
- Live booking integrity query: zero sold-seat ownership mismatches, zero order
  seat-count mismatches, and zero successful payments without orders.
- Production dependency scan: three advisory reports — high-severity `js-yaml`
  resource consumption under `@tanstack/react-start`, plus moderate `semver`
  range-parsing reports under `@tanstack/react-start` and `@tanstack/router-plugin`.
  These were reported, not fixed, in this audit.
- Deep security analysis: completed at 07:56:01 UTC against commit `17b4d54`.
  It reported the existing critical mock-checkout issue: made-up card numbers can
  mark seats sold without a real charge. This remains open; the app is not ready
  to sell real tickets. The returned scan is flagged as not up to date relative
  to subsequent documentation commits, and is not a certification of the latest revision.
- Booking regression tests: `bun run test --maxWorkers=2` completed with **23 passed,
  0 failed**, across two test files in 62.34 seconds (started at 07:54:05 UTC).

The existing demo-only payment and bearer-capability limitations remain. No security
findings were ignored or marked fixed during this audit.

**Follow-up fix (2027-01-01):** the "anyone can book seats without paying" finding is closed by
the server-checked demo access code described above. A regression case confirms that an empty,
wrong or unconfigured code sells nothing and leaves the hold untouched.

## Trade-offs and what comes next

- **Demo payments only, behind an access code.** There is no real charge, refund, card validation by a processor,
  or ticket email delivery. Never use this app to sell real tickets until a real provider,
  verified callbacks and independently recoverable reconciliation are integrated.
- **Recovery is request-driven.** A stored successful charge whose finalization was interrupted
  is recovered on a subsequent payment retry. An abandoned attempt remains durably identifiable
  by `gateway_status = 'succeeded' AND status = 'pending'`; there is no autonomous reconciler.
  Refund-required rows with no `refunded_at` remain outstanding. Do not claim automatic
  real-money refund delivery or eventual reconciliation without another request.
- **Polling, not push.** Correct for the small demo's presentation, not evidence of 500,000-viewer
  capacity. The design note describes the future cache/admission/push architecture.
- **No accounts, waiting room or request limiting.** The capability model and public demo remain.
  No rate-limiting implementation was added to the booking backend.
- **Lazy expiry.** Free seats are immediately reclaimable by timestamp; historical statuses
  are not swept continuously. No recurring cleanup cost was introduced.
- **One show on screen.** The schema supports multiple events, but the page uses the seeded demo.
