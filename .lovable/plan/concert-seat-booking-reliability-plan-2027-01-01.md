# Concert Seat Booking reliability plan

## Goal and scope

Improve the existing application incrementally, without rebuilding it or changing its visual design. Preserve five-minute holds, atomic multi-seat booking, the existing server-only database boundary, and the demo payment flow. Prioritize correctness and recovery before optional realtime updates.

No application files or database rows have been changed during this audit. Tests that create booking data will run only after approval.

## Confirmed audit findings

### Existing protections to preserve

- `hold_seats` in the checked-in SQL sorts requested seats and locks eligible rows before creating an all-or-nothing hold.
- The deployed database has a unique order per hold and unique payment idempotency keys.
- All five booking tables have RLS enabled with no policies. Although `anon` and `authenticated` currently have table privileges, their row access is blocked by RLS. The deployed booking functions have execution restricted to the owner and service role.
- The server derives payment amounts from the hold rather than accepting an amount from the browser. Input validation already checks email, UUIDs, seat counts, and card-number format.
- The existing integration suite contains six cases covering contention, overlapping reservations, expiry, repeated completion, declines, and refund-required results. They have not been rerun in this planning turn.
- A live aggregate invariant query found zero sold-seat/order mismatches, zero order seat-count mismatches, and zero unmatched successful payments or orders. This describes current rows, not proof against every race.

### Highest-priority gaps

1. **Payment finalization has a race window.** The deployed `complete_payment` counts held seats without locking them, then creates an order and updates seats without verifying the updated count. An expired-seat reclaim can race between those operations. This is a confirmed code gap; the failing interleaving still needs a regression test.
2. **Payment attempts are not securely bound to their hold in SQL.** `begin_payment` resets an existing payment to pending on an idempotency-key conflict without checking its hold. `complete_payment` updates by key alone and does not require a matching pending attempt before finalization. Stale or mismatched attempts can affect another attempt's records or state.
3. **Refund completion is not persisted.** The refund helper only writes a warning; the payment record remains `refund_required`, while the user message says the charge was refunded. The gateway is a demo and makes no real charge.
4. **Unknown outcomes are treated too confidently.** Gateway exceptions become declines, and the generic server-error message says no charge happened. A failure after a successful charge cannot safely make that claim.
5. **Browser recovery can lose the reservation.** The hold ID is saved only after a second request retrieves its details; release clears the local hold even when the request fails; restored-hold failures are swallowed. Payment attempt keys exist only in memory, and the browser countdown is not refreshed from the extended hold after payment begins.
6. **Expiry is logically correct but not physically synchronized.** The live database currently contains two elapsed holds still marked active and seven elapsed seats still marked held. Reads treat elapsed holds as expired/free, so these counts alone do not indicate unavailable inventory or double booking.
7. **Lock ordering is incomplete across write paths.** The checked-in hold function explicitly orders seat locks, but release, payment preparation, and finalization use seat updates without the same explicit ordering.
8. **Coverage omits the dangerous interleavings and failure recovery.** Existing tests do not force finalization versus reclaim, cross-hold key reuse, stale completion, denied browser writes, or lost network responses. Some test helpers ignore RPC errors, and cleanup ignores deletion errors.

### Security scan status

The basic security scan returned no issues. A deep security scan has started and will report separately; this is not a claim that the application is secure. Incorporate actionable deep-scan findings before declaring the security work complete.

## Implementation order

### 1. Establish regression tests and reliable fixtures

- Extend `src/test/booking.integration.test.ts` using isolated throwaway events, explicit RPC-error handling, and checked cleanup.
- Capture the finalization/reclaim race with controlled interleavings, not timing guesses alone; include both possible winners.
- Add mismatched and reused payment-key cases, completion without a begun attempt, stale failure after a newer attempt, and duplicate success/refund callbacks.
- Retain all six existing cases and add invariants checking seat ownership, order seat counts, payment amounts, and terminal state preservation.
- Add separate server-flow tests with an injected demo gateway for delay, unknown charge outcome, finalization failure, and refund failure.

Run targeted tests after each corresponding change. Never count skipped database tests as passing coverage.

### 2. Harden SQL transactions and payment identity

Use a new additive Lovable Cloud migration; never edit or reapply the original core migration.

- Make every function lock relevant seat rows in ascending ID order before checking or changing them. Document the hold/payment/seat lock hierarchy and avoid introducing a reverse-order hold lock during reclamation.
- In finalization, validate the exact attempt and lock the seats before checking ownership. Create the order, sell all expected seats, and update the hold/payment together; otherwise sell none and durably record any necessary refund.
- Reject idempotency keys attached to another hold. Preserve completed attempt records instead of resetting them to pending.
- Identify the currently authorized attempt, so an old decline or callback cannot reopen a hold or overwrite a newer result.
- Return the existing outcome for repeated terminal requests. Do not authorize another charge just because a request was retried.
- Keep amounts authoritative in SQL and validate success/reference consistency before recording success.
- Preserve existing function signatures where possible; add nullable/defaulted fields only where needed for durable attempt identity and recovery.

Verify the resulting deployed function definitions, permissions, and constraints, then rerun contention and payment tests.

### 3. Preserve expiry correctness and synchronize touched state

- Keep timestamp-based eligibility: a seat becomes claimable when its valid hold deadline passes, even without a timer or background job.
- Use a fresh database clock after lock waits for deadline checks and creation of the five-minute hold; keep one consistent deadline for its seats and hold.
- Synchronize elapsed states when existing booking operations safely touch them, without introducing conflicting lock orders.
- Keep the payment grace period explicit, prevent release during an in-flight attempt, and test completion at and beyond the deadline alongside reclamation.
- Return the authoritative hold state/deadline to recovery callers. Never let a stale browser timer discard an unresolved payment.

Do not introduce a permanent polling cleanup job just to make stored statuses match display statuses. Document effective versus stored state and test that expired inventory is immediately reclaimable.

### 4. Make payment and refund recovery durable

- Keep payments in demo mode; do not add a real provider or collect production card data as part of this request.
- Model pending/unknown, declined, succeeded, refund-required, and confirmed-refunded outcomes durably using the existing payments table with only necessary additive fields or validated state extensions.
- Distinguish a definite decline from an unknown charge outcome. Recover the same attempt and reference before permitting a new charge.
- Make demo charge/refund results reproducible and idempotent without process-local state. All booking/payment record mutations remain SQL-function calls through `booking.server.ts`.
- Persist refund confirmation only after the gateway reports success, and preserve the outstanding obligation if it fails.
- Replace false assurances with accurate messages: processing/unknown, refund pending, and refund confirmed.
- Document the real-provider boundary: provider idempotency, verified callbacks, and reconciliation are prerequisites for real-money operation, not capabilities claimed by the demo.

### 5. Repair network recovery without redesigning the page

- Save the returned hold capability before requesting its details; retain it when retrieval or release fails.
- Make hold creation retry-safe with a durable request identifier on the existing holds table, so a lost response can recover the same hold rather than reserve another set.
- Recover payment attempt identity and status from Lovable Cloud across reloads. Browser storage may keep the opaque capability, not serve as the source of truth for booking state.
- Refresh hold status/deadline after preparation, declines, uncertain responses, reconnects, and return-to-tab.
- Do not silently swallow restored-hold failures or tell a buyer a failed release succeeded.
- Keep the last seat map visible during temporary failures, show a restrained stale/offline notice, and refetch after reconnect.

Verify in two independent browser contexts, including reload during payment and interrupted requests.

### 6. Tighten access and measure performance

- Revoke unnecessary direct table and sequence privileges from `anon` and `authenticated`, preserving service-role operation and RLS with no browser policies.
- Verify anonymous and authenticated denial of booking-table writes and direct booking RPC execution; verify that normal server-mediated bookings still work.
- Preserve capability-based booking without adding accounts, profile tables, or changing existing access semantics.
- Inspect query plans and representative timing for the seat map, hold lookup, and write paths. Existing indexes cover event lookup, hold/order foreign keys, and unique payment keys; do not add duplicate indexes speculatively.
- Add a targeted index only if measurements demonstrate a missing access path.
- Keep the existing polling strategy for this reliability pass. Direct row-based Realtime would require widening browser access, and expiry alone emits no row change. Revisit only with a secure, data-free notification approach, missed-event recovery, and demonstrated benefit; do not weaken RLS to enable it.

## Technical changes and reporting

Expected edited files:

- `src/lib/booking.server.ts`: payment orchestration and durable outcome recovery.
- `src/lib/booking.functions.ts`: validated request identity and recovery inputs.
- `src/lib/booking.ts`: typed recovery results and truthful messages.
- `src/routes/index.tsx`: targeted recovery, countdown, and network-status behavior only.
- `src/test/booking.integration.test.ts`: real-database regression and permission tests.
- Additional tests under `src/test/`: demo gateway and browser-facing recovery logic.
- `README.md`: architecture, locking hierarchy, state transitions, demo limitations, commands, and dated actual results.
- New tool-generated migrations under `drizzle/migrations/`: additive function/permission changes and only necessary durable recovery fields.

Do not hand-edit generated clients, database types, migration journals, or the original migration. Keep current architecture rules and record only any new architectural decision that remains relevant.

## Verification and completion criteria

- Run the project's tests with at most two workers after each increment; report passes, failures, skips, and environment limitations separately.
- Exercise finalization/reclaim races, overlapping multi-seat requests, five-minute deadlines, repeated attempts, unknown outcomes, refund retries, and access denials.
- Verify invariants after each race: every order owns all purchased seats, each sold seat has exactly its matching order, and every successful charge is matched to an order or a recorded refund obligation.
- Check the running app at 1280×1800 in two browser contexts for hold/release, contention, reload recovery, decline/retry, success, and disconnect/reconnect behavior.
- Resolve current build errors, inspect security results, and rerun basic security checks after permission changes.
- Update README only with results actually obtained; distinguish tests from design targets. Do not claim 50,000-seat/500,000-arrival scalability without a representative load test.
- The final report names changed files, applied migrations, actual test results, any unresolved scan findings, and remaining real-provider requirements.

## Out of scope

No rewrite, visual redesign, new account system, waiting room, rate-limiting implementation, real payment provider, speculative caching layer, or unmeasured scalability claim. Realtime is deferred unless a secure and measurable benefit is established.
