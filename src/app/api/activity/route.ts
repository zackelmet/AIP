import { NextRequest, NextResponse } from "next/server";
import { initializeAdmin } from "@/lib/firebase/firebaseAdmin";
import { verifyAuth } from "@/lib/auth/verifyAuth";

export async function POST(request: NextRequest) {
  try {
    const admin = initializeAdmin();
    const firestore = admin.firestore();

    const authToken = await verifyAuth(request);
    if (!authToken) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const userId = authToken.uid;
    const body = await request.json();

    const { type, title, description, target, engagementId, metadata } = body;

    if (!type || !title) {
      return NextResponse.json(
        { error: "Missing required fields: type, title" },
        { status: 400 },
      );
    }

    const activityLog = {
      userId,
      type,
      title,
      description: description || "",
      target: target || null,
      engagementId: engagementId || null,
      metadata: metadata || {},
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    };

    const docRef = await firestore.collection("activityLogs").add(activityLog);

    return NextResponse.json({
      success: true,
      id: docRef.id,
    });
  } catch (error: any) {
    console.error("Error creating activity log:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  try {
    const admin = initializeAdmin();
    const firestore = admin.firestore();

    const authToken = await verifyAuth(request);
    if (!authToken) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const userId = authToken.uid;
    const { searchParams } = new URL(request.url);
    const limitParam = searchParams.get("limit") || "50";
    const engagementId = searchParams.get("engagementId");

    let query = firestore
      .collection("activityLogs")
      .where("userId", "==", userId)
      .orderBy("timestamp", "desc")
      .limit(parseInt(limitParam));

    if (engagementId) {
      query = firestore
        .collection("activityLogs")
        .where("userId", "==", userId)
        .where("engagementId", "==", engagementId)
        .orderBy("timestamp", "desc")
        .limit(parseInt(limitParam));
    }

    const snapshot = await query.get();
    const activities = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    return NextResponse.json({ activities });
  } catch (error: any) {
    console.error("Error fetching activity logs:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}
