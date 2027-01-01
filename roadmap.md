# Reliability work
- [x] Harden transactions, payment identity, expiry and permissions.
- [x] Add durable demo payment/refund recovery and retry-safe reservations.
- [x] Repair browser network and countdown recovery.
- [x] Run regression tests, browser checks, review and update README with actual results.

# Confirmation ticket
- [x] Create a ticket-style successful booking display with a demo QR reference.
- [x] Document the QR's demo-only limitations without changing checkout rules.
- [x] Check the ticket in the running app at desktop and phone sizes using a simulated paid-booking recovery response; routing regression passed.

# Monitoring fixes
- [x] Keep confirmed tickets available after refresh and prevent seat clicks from dismissing them.
- [ ] Email each buyer their confirmed ticket and QR code; waiting for an email sender domain to be configured.
