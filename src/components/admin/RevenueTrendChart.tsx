"use client";

import { faChartLine } from "@fortawesome/free-solid-svg-icons/faChartLine";
import { faSpinner } from "@fortawesome/free-solid-svg-icons/faSpinner";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { useEffect, useState } from "react";

type RevenueMonth = {
  month: string;
  label: string;
  year: number;
  revenueCents: number;
};

export default function RevenueTrendChart() {
  const [months, setMonths] = useState<RevenueMonth[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    fetch("/api/admin/revenue-history")
      .then((response) => response.json())
      .then((data) => {
        if (!active) return;
        setMonths(data.months || []);
        setUnavailable(data.unavailable === true);
      })
      .catch(() => {
        if (!active) return;
        setMonths([]);
        setUnavailable(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const maxCents = Math.max(...months.map((m) => m.revenueCents), 0);
  const dollars = (cents: number) =>
    `$${(cents / 100).toLocaleString("en-US", {
      minimumFractionDigits: 2,
    })}`;

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <p className="text-xs uppercase tracking-widest text-[var(--text-muted)]">
          Last 12 months
        </p>
        <FontAwesomeIcon
          icon={faChartLine}
          className="text-green-theme text-xs"
        />
      </div>

      {loading ? (
        <div className="h-24 flex items-center justify-center text-xs text-[var(--text-muted)]">
          <FontAwesomeIcon icon={faSpinner} className="animate-spin mr-2" />
          Loading…
        </div>
      ) : unavailable ? (
        <p className="h-24 flex items-center justify-center text-xs text-[var(--text-muted)]">
          Revenue trend unavailable
        </p>
      ) : (
        <div className="h-24 flex items-end gap-1.5">
          {months.map((month) => {
            const height =
              maxCents > 0
                ? Math.max(4, (month.revenueCents / maxCents) * 84)
                : 4;
            return (
              <div
                key={month.month}
                className="group relative min-w-0 flex-1 flex flex-col items-center justify-end gap-1"
                title={`${month.label} ${month.year}: ${dollars(month.revenueCents)}`}
              >
                <span className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded bg-black/85 px-1.5 py-0.5 text-[9px] font-semibold text-white opacity-0 transition-opacity group-hover:opacity-100">
                  {dollars(month.revenueCents)}
                </span>
                <div
                  className="w-full rounded-t bg-[#34D399]/80"
                  style={{ height: `${height}px` }}
                />
                <span className="text-[9px] text-[var(--text-muted)]">
                  {month.label}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
