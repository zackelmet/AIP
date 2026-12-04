import { NextRequest, NextResponse } from "next/server";
import { initializeAdmin } from "@/lib/firebase/firebaseAdmin";
import { verifyAdmin } from "@/lib/auth/verifyAuth";
import { detectReportMime, reportExtension } from "@/lib/security/fileType";
import { audit } from "@/lib/security/audit";
import { sendPentestReportReadyEmail } from "@/lib/email/resend";

const admin = initializeAdmin();

export const dynamic = "force-dynamic";

// Allow up to 20 MB file uploads (Next.js App Router default is 4 MB)
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    // Verify caller is admin via cryptographically verified ID token
    const token = await verifyAdmin(request);
    if (!token) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const uid = token.uid;

    // Parse multipart form
    const formData = await request.formData();
    const pentestId = formData.get("pentestId") as string | null;
    const file = formData.get("file") as File | null;

    if (!pentestId || !file) {
      return NextResponse.json(
        { error: "pentestId and file are required" },
        { status: 400 },
      );
    }

    const allowedTypes = [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ];
    if (file.type && !allowedTypes.includes(file.type)) {
      return NextResponse.json(
        { error: "Only PDF and DOCX files are accepted" },
        { status: 400 },
      );
    }

    const fileBuffer = Buffer.from(await file.arrayBuffer());
    if (fileBuffer.length > 20 * 1024 * 1024) {
      return NextResponse.json(
        { error: "File must be under 20MB" },
        { status: 400 },
      );
    }
    const detectedType = detectReportMime(fileBuffer);
    if (!detectedType || (file.type && file.type !== detectedType)) {
      return NextResponse.json(
        { error: "File contents do not match a valid PDF or DOCX" },
        { status: 400 },
      );
    }

    const ext = reportExtension(detectedType);

    // Verify pentest doc exists
    const pentestRef = admin.firestore().collection("pentests").doc(pentestId);
    const pentestDoc = await pentestRef.get();
    if (!pentestDoc.exists) {
      return NextResponse.json({ error: "Pentest not found" }, { status: 404 });
    }

    // Resolve bucket — trim whitespace and strip any surrounding quotes from env var
    const bucketName = (process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "")
      .trim()
      .replace(/^["']|["']$/g, "");
    if (!bucketName) {
      console.error("NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET is not set");
      return NextResponse.json(
        { error: "Storage not configured" },
        { status: 500 },
      );
    }
    console.log("Using storage bucket:", bucketName);

    const bucket = admin.storage().bucket(bucketName);
    const storagePath = `reports/${pentestId}.${ext}`;

    const storageFile = bucket.file(storagePath);
    await storageFile.save(fileBuffer, {
      metadata: {
        contentType: detectedType,
        metadata: {
          uploadedBy: uid,
          pentestId,
          uploadedAt: new Date().toISOString(),
        },
      },
    });

    // Write the storage path back to the pentest doc
    await pentestRef.update({
      reportUrl: storagePath,
      reportUploadedAt: admin.firestore.FieldValue.serverTimestamp(),
      status: "completed",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await audit("report.uploaded", {
      pentestId,
      uploadedBy: uid,
      contentType: detectedType,
      bytes: fileBuffer.length,
    });

    // Notify the client their report is ready (fire-and-forget; never throws).
    const pentestData = pentestDoc.data();
    const ownerId: string | undefined = pentestData?.userId;
    let clientEmail: string | null = null;
    if (ownerId) {
      const userSnap = await admin
        .firestore()
        .collection("users")
        .doc(ownerId)
        .get();
      clientEmail = (userSnap.data()?.email as string) || null;
    }
    await sendPentestReportReadyEmail({
      userEmail: clientEmail,
      target: pentestData?.targetUrl || "your target",
      targetOrg: pentestData?.targetOrg || null,
      type: pentestData?.type || "",
      pentestId,
    });

    return NextResponse.json({ success: true, storagePath });
  } catch (error: any) {
    console.error("Error uploading report:", error?.message ?? error);
    return NextResponse.json(
      { error: error?.message ?? "Internal server error" },
      { status: 500 },
    );
  }
}
