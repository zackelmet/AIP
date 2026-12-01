import { NextRequest, NextResponse } from "next/server";
import { verifyAdmin } from "@/lib/auth/verifyAuth";
import { getStripeServerSide } from "@/lib/stripe/getStripeServerSide";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type RevenueMonth = {
  month: string;
  label: string;
  year: number;
  revenueCents: number;
};

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function buildMonths(now: Date): RevenueMonth[] {
  return Array.from({ length: 12 }, (_, index) => {
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1),
    );
    return {
      month: monthKey(date),
      label: date.toLocaleDateString("en-US", {
        month: "short",
        timeZone: "UTC",
      }),
      year: date.getUTCFullYear(),
      revenueCents: 0,
    };
  });
}

export async function GET(request: NextRequest) {
  try {
    const token = await verifyAdmin(request);
    if (!token)
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const now = new Date();
    const months = buildMonths(now);
    const byMonth = new Map(months.map((month) => [month.month, month]));

    if (!process.env.STRIPE_SECRET_KEY) {
      return NextResponse.json({ months, unavailable: true });
    }

    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1),
    );
    const end = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    );

    try {
      const stripe = await getStripeServerSide();
      let hasMore = true;
      let startingAfter: string | undefined;

      while (hasMore) {
        const sessions = await stripe.checkout.sessions.list({
          limit: 100,
          created: {
            gte: Math.floor(start.getTime() / 1000),
            lt: Math.floor(end.getTime() / 1000),
          },
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        });

        for (const session of sessions.data) {
          if (session.payment_status !== "paid") continue;
          const amount = session.amount_total || 0;
          if (amount <= 0) continue;
          const created = new Date(session.created * 1000);
          const month = byMonth.get(monthKey(created));
          if (month) month.revenueCents += amount;
        }

        hasMore = sessions.has_more;
        startingAfter = sessions.data.length
          ? sessions.data[sessions.data.length - 1].id
          : undefined;
      }
    } catch (error) {
      console.error("Revenue history aggregation failed:", error);
      return NextResponse.json({ months, unavailable: true });
    }

    return NextResponse.json({ months, unavailable: false });
  } catch (error) {
    console.error("Revenue history error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
