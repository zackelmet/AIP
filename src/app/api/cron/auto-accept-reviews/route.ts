import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { adminDb } from "@/lib/firebase/firebaseAdmin";
import { FieldValue, Transaction } from "firebase-admin/firestore";
import { sendPentestReportReadyEmail } from "@/lib/email/resend";
import { audit } from "@/lib/security/audit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const REVIEW_WINDOW_MS = 23 * 60 * 60 * 1000;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function authorized(request: NextRequest): boolean {
  const expected =
    process.env.CRON_SECRET || process.env.PENTEST_WEBHOOK_SECRET || "";
  if (!expected) return false;
  const provided =
    request.headers.get("x-cron-secret") ||
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ||
    "";
  return !!provided && safeEqual(provided, expected);
}

function deadlineMs(data: any): number {
  const fromAuto =
    data.autoAcceptAt?.toMillis?.() ??
    (data.autoAcceptAt ? new Date(data.autoAcceptAt).getTime() : 0);
  if (fromAuto) return fromAuto;
  const fromReview =
    data.reviewStartedAt?.toMillis?.() ??
    (data.reviewStartedAt ? new Date(data.reviewStartedAt).getTime() : 0);
  return fromReview ? fromReview + REVIEW_WINDOW_MS : 0;
}

async function collectDue() {
  const snap = await adminDb
    .collection("pentests")
    .where("status", "==", "review")
    .limit(200)
    .get();

  const now = Date.now();
  const due: Array<{ id: string; data: any }> = [];
  let skippedNoReport = 0;

  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.autoAcceptPaused === true) continue;
    const deadline = deadlineMs(data);
    if (!deadline || deadline > now) continue;
    if (!(data.reportStoragePath || data.reportUrl)) {
      skippedNoReport += 1;
      continue;
    }
    due.push({ id: doc.id, data });
  }

  return { due, skippedNoReport, totalReview: snap.size };
}

async function handle(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    if (request.nextUrl.searchParams.get("dryRun") === "1") {
      const { due, skippedNoReport, totalReview } = await collectDue();
      return NextResponse.json({
        dryRun: true,
        totalReview,
        dueCount: due.length,
        skippedNoReport,
        due: due.map(({ id, data }) => ({
          id,
          userId: data.userId,
          target: data.targetUrl || data.target || "",
          autoAcceptAt: deadlineMs(data)
            ? new Date(deadlineMs(data)).toISOString()
            : null,
          report: data.reportStoragePath || data.reportUrl || null,
        })),
      });
    }

    const { due, skippedNoReport } = await collectDue();
    const accepted: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];

    for (const item of due) {
      const ref = adminDb.collection("pentests").doc(item.id);
      let claimed: any = null;

      try {
        await adminDb.runTransaction(async (tx: Transaction) => {
          const fresh = await tx.get(ref);
          if (!fresh.exists) return;
          const data = fresh.data()!;
          if (data.status !== "review" || data.autoAcceptPaused === true)
            return;
          if (deadlineMs(data) > Date.now()) return;
          if (!(data.reportStoragePath || data.reportUrl)) return;

          tx.update(ref, {
            status: "completed",
            reviewedBy: "system:auto-accept",
            reviewedAt: FieldValue.serverTimestamp(),
            completedAt: FieldValue.serverTimestamp(),
            autoAccepted: true,
            autoAcceptedAt: FieldValue.serverTimestamp(),
            autoAcceptPaused: false,
            updatedAt: FieldValue.serverTimestamp(),
          });
          claimed = data;
        });
      } catch (e: any) {
        if (String(e?.message || "").includes("contention")) continue;
        errors.push({ id: item.id, error: e?.message || "transaction failed" });
        continue;
      }

      if (!claimed) continue;
      accepted.push(item.id);

      try {
        const owner = await adminDb
          .collection("users")
          .doc(claimed.userId)
          .get();
        const ownerEmail = owner.data()?.email as string | undefined;
        if (ownerEmail) {
          await sendPentestReportReadyEmail({
            userEmail: ownerEmail,
            target: claimed.targetUrl || claimed.target || "your target",
            targetOrg: claimed.targetOrg || null,
            type: claimed.type || "",
            pentestId: item.id,
          });
        }
      } catch (e) {
        console.error("[auto-accept] report email error:", e);
      }

      await audit("pentest.auto_accepted", {
        pentestId: item.id,
        target: claimed.targetUrl || claimed.target || null,
      }).catch(() => {});
    }

    return NextResponse.json({
      success: true,
      accepted: accepted.length,
      acceptedIds: accepted,
      skippedNoReport,
      errors,
    });
  } catch (error: any) {
    console.error("auto-accept-reviews cron failed:", error);
    return NextResponse.json(
      { error: error?.message || "Internal server error" },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
