/**
 * Production smoke test — auto-dispatch (2026-11-30)
 *
 * ⚠️ POLICY: new launches auto-dispatch, so this script burns OpenRouter
 *      tokens and one credit. It refuses to run unless `--dispatch` is passed.
 *
 * End-to-end against https://ai.affordablepentesting.com:
 *   1. Mints an ID token for the smoke user (custom token -> identitytoolkit)
 *   2. Launches a pentest via POST /api/pentests (deducts 1 credit!)
 *   3. Asserts auto-dispatch moved it to status=running with dispatchedBy=auto
 *   4. Confirms it is NOT stuck in the admin dispatch-retry queue
 *   5. Waits (bounded) for the VPS callback to flip the doc to review
 *
 * Usage:
 *   node scripts/smokeTestDispatch.mjs --dispatch
 *   node scripts/smokeTestDispatch.mjs --dispatch <minutes>
 *
 * Target defaults to https://ai.affordablepentesting.com (owned/authorized).
 */

import admin from "firebase-admin";
import { readFileSync } from "fs";
import { createRequire } from "module";
import { setTimeout as sleep } from "timers/promises";

const require = createRequire(import.meta.url);

// Load .env.local + .env.vercel (same loader as smoke-test.mjs)
for (const f of [".env.local", ".env.vercel"]) {
  const text = readFileSync(new URL(`../${f}`, import.meta.url), "utf-8");
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    v = v.replace(/^"(.*)"\s*$/, "$1").replace(/\\n$/, "").replace(/\\n/g, "\n");
    process.env[k] = v;
  }
}

const BASE_URL = "https://ai.affordablepentesting.com";
const API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
const VPS_RUNNER_URL = process.env.VPS_JOB_RUNNER_URL;

if (!API_KEY) {
  console.error("Missing NEXT_PUBLIC_FIREBASE_API_KEY in env");
  process.exit(1);
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey: (process.env.FIREBASE_ADMIN_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    }),
  });
}
const db = admin.firestore();

const SMOKE_EMAIL = "zack@msppentesting.com";
const ALLOW_DISPATCH = process.argv.includes("--dispatch");
const TARGET = process.argv[5] || BASE_URL;
const PENTEST_TYPE = "web_app";
const WAIT_MINUTES = Number(process.argv[3] || 10);

if (!ALLOW_DISPATCH) {
  console.log("   POLICY: auto-dispatch is live; pass --dispatch to run this live smoke test.");
  process.exit(0);
}

let passed = 0, failed = 0;
const pass = (m) => { passed++; console.log(`   ✅ ${m}`); };
const fail = (m) => { failed++; console.error(`   ❌ ${m}`); };

async function findSmokeUid() {
  try {
    const u = await admin.auth().getUserByEmail(SMOKE_EMAIL);
    return u.uid;
  } catch {
    const snap = await db.collection("users").where("email", "==", SMOKE_EMAIL).get();
    if (!snap.empty) return snap.docs[0].id;
    throw new Error(`No user found for ${SMOKE_EMAIL}`);
  }
}

async function getIdToken(uid) {
  const customToken = await admin.auth().createCustomToken(uid);
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  const data = await res.json();
  if (!res.ok || !data.idToken) throw new Error(`Token exchange failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

async function waitForStatus(id, expected, min, max) {
  const end = Date.now() + max * 60_000;
  while (Date.now() < end) {
    const doc = await db.collection("pentests").doc(id).get();
    const s = doc.exists ? doc.data()?.status : null;
    if (s === expected) return doc.data();
    process.stdout.write(`   …status=${s || "?"} (waiting for ${expected})\r`);
    await sleep(min * 1000);
  }
  return null;
}

async function run() {
  console.log("\n🚀  VPS DISPATCH GATE — PROD SMOKE TEST");
  console.log(`   Target : ${BASE_URL}`);
  console.log(`   Scan   : ${PENTEST_TYPE} -> ${TARGET}`);
  console.log("═══════════════════════════════════════\n");

  const uid = await findSmokeUid();
  const idToken = await getIdToken(uid);
  const authHeader = { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` };

  // 1. Launch
  console.log("1️⃣  Launch pentest via POST /api/pentests…");
  let pentestId;
  try {
    const res = await fetch(`${BASE_URL}/api/pentests`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({
        type: PENTEST_TYPE,
        targetUrl: TARGET,
        targets: [TARGET],
        userRoles: null,
      }),
    });
    const data = await res.json();
    if (res.ok && data.pentestId) {
      pentestId = data.pentestId;
      pass(`created ${pentestId}`);
    } else {
      fail(`HTTP ${res.status}: ${JSON.stringify(data)}`);
      return;
    }
  } catch (e) {
    fail(`create failed: ${e.message}`);
    return;
  }

  // 2. Assert auto-dispatch -> running
  console.log("\n2️⃣  Assert auto-dispatch -> running…");
  const dispatched = await waitForStatus(pentestId, "running", 2, 1);
  if (dispatched?.dispatchedAt && dispatched.dispatchedBy === "auto") {
    pass("status=running, dispatchedBy=auto, dispatchedAt set");
  } else {
    const d = await db.collection("pentests").doc(pentestId).get();
    const data = d.data();
    fail(
      `not auto-dispatched: status=${JSON.stringify(data?.status)} ` +
        `dispatchError=${JSON.stringify(data?.dispatchError)}`,
    );
    return;
  }

  // 3. It must not be stuck in the retry queue
  console.log("\n3️⃣  Admin dispatch-retry queue…");
  const qRes = await fetch(`${BASE_URL}/api/admin/active-pentests?status=pending_dispatch`, { headers: authHeader });
  const qData = await qRes.json();
  if (qRes.ok && !(qData.pentests || []).some((p) => p.pentestId === pentestId)) {
    pass("pentest is not stuck in the dispatch-retry queue");
  } else {
    fail(`queue fetch: HTTP ${qRes.status} ${JSON.stringify(qData).slice(0, 200)}`);
  }

  // 4. Wait for VPS callback -> review
  console.log(`\n4️⃣  Waiting up to ${WAIT_MINUTES} min for VPS callback (status -> review)…`);
  const final = await waitForStatus(pentestId, "review", 15, WAIT_MINUTES);
  if (final) {
    pass(`callback received: status=review, findings=${(final.vulnerabilities || []).length}`);
  } else {
    fail("timeout waiting for status=review (job may still be running — check VPS)");
  }

  console.log("\n═══════════════════════════════════════");
  console.log(`   ✅ Passed: ${passed}`);
  console.log(`   ❌ Failed: ${failed}`);
  console.log(`   Pentest: ${pentestId}`);
  console.log("═══════════════════════════════════════");
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error("Unhandled:", e);
  process.exit(1);
});