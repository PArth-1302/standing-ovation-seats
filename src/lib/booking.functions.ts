import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { DEMO_EVENT_ID } from "./booking";
import {
  fetchHold,
  fetchHoldByRequest,
  fetchSeatMap,
  holdSeatsInDb,
  payForHoldFlow,
  releaseHoldInDb,
} from "./booking.server";

// The hold id is an unguessable UUID that only the person who made the hold
// receives, so it doubles as the proof that a caller may pay for or release it.

export const getSeatMap = createServerFn({ method: "GET" }).handler(async () =>
  fetchSeatMap(DEMO_EVENT_ID),
);

export const getHold = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ holdId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => fetchHold(data.holdId));

export const getHoldByRequest = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ requestKey: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => fetchHoldByRequest(data.requestKey));

export const holdSeats = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z.object({ seatIds: z.array(z.number().int().positive()).min(1).max(6), requestKey: z.string().uuid().optional() }).parse(d),
  )
  .handler(async ({ data }) => holdSeatsInDb(DEMO_EVENT_ID, data.seatIds, data.requestKey));

export const releaseHold = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ holdId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => releaseHoldInDb(data.holdId));

export const payForHold = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z
      .object({
        holdId: z.string().uuid(),
        idempotencyKey: z.string().uuid(),
        email: z.string().trim().email().max(254),
        demoCode: z.string().trim().max(200),
        cardNumber: z
          .string()
          .transform((s) => s.replace(/[\s-]/g, ""))
          .pipe(z.string().regex(/^\d{12,19}$/)),
      })
      .parse(d),
  )
  .handler(async ({ data }) => payForHoldFlow(data));
