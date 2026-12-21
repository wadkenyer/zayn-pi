import crypto from "crypto";

const SUBSCRIPTION_CONFIG = Object.freeze({
  serviceId: 645,
  serviceName: "ZAYN PI Salon Pro",
  network: "testnet",
  pricePerMonthTestPi: 5,
  trialDays: 7,
  approvalLengthPeriods: 1,
  merchantWalletPrefix: "GA64BS2T",
  merchantWalletSuffix: "YBIQZ",
});

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || process.env.ALLOWED_ORIGIN || "https://zayn-pi.vercel.app";
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function setCorsHeaders(req, res) {
  const allowedOrigins = getAllowedOrigins();
  const requestOrigin = req.headers.origin;

  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || "";
  const [scheme, token] = authHeader.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return null;
  }
  return token.trim();
}

async function verifyPiAccessToken(accessToken) {
  const piApiKey = process.env.PI_API_KEY;
  if (!piApiKey) {
    const err = new Error("PI_API_KEY is not configured");
    err.statusCode = 500;
    throw err;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch("https://api.minepi.com/v2/me", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Pi-Api-Key": piApiKey,
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      const err = new Error("Invalid or expired Pi session token");
      err.statusCode = 401;
      throw err;
    }

    const profile = await response.json();
    if (!profile?.uid) {
      const err = new Error("Unable to resolve Pi user identity");
      err.statusCode = 401;
      throw err;
    }

    return profile;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function readSubscriptionRecord(uid, serviceId) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");

  if (!projectId || !clientEmail || !privateKey) {
    return {
      source: "unconfigured_store",
      record: null,
    };
  }

  const { initializeApp, cert, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");

  const app =
    getApps()[0] ||
    initializeApp({
      credential: cert({ projectId, clientEmail, privateKey }),
    });

  const db = getFirestore(app);
  const docId = `${uid}_${serviceId}`;
  const snap = await db.collection("salon_subscriptions").doc(docId).get();

  return {
    source: "firestore",
    record: snap.exists ? snap.data() : null,
  };
}

function normalizeSubscriptionState(record, nowMs) {
  if (!record) {
    return {
      status: "none",
      hasProAccess: false,
      trialActive: false,
      expiresAt: null,
    };
  }

  const trialEndsAtMs = record.trialEndsAt ? Date.parse(record.trialEndsAt) : 0;
  const expiresAtMs = record.expiresAt ? Date.parse(record.expiresAt) : 0;
  const status = String(record.status || "inactive");

  const trialActive = status === "trialing" && trialEndsAtMs > nowMs;
  const periodActive =
    (status === "active" || status === "approved") && expiresAtMs > nowMs;

  return {
    status: trialActive ? "trialing" : periodActive ? "active" : "expired",
    hasProAccess: trialActive || periodActive,
    trialActive,
    expiresAt: record.expiresAt || record.trialEndsAt || null,
  };
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Missing Bearer token" });
  }

  try {
    const piUser = await verifyPiAccessToken(token);
    const { source, record } = await readSubscriptionRecord(
      piUser.uid,
      SUBSCRIPTION_CONFIG.serviceId
    );

    const nowMs = Date.now();
    const state = normalizeSubscriptionState(record, nowMs);

    const auditRef = crypto
      .createHash("sha256")
      .update(`${piUser.uid}:${SUBSCRIPTION_CONFIG.serviceId}`)
      .digest("hex")
      .slice(0, 12);

    return res.status(200).json({
      serviceId: SUBSCRIPTION_CONFIG.serviceId,
      serviceName: SUBSCRIPTION_CONFIG.serviceName,
      network: SUBSCRIPTION_CONFIG.network,
      username: piUser.username || null,
      subscription: state,
      storeSource: source,
      auditRef,
    });
  } catch (err) {
    const statusCode = err?.statusCode || 500;
    const message =
      statusCode === 401
        ? "Unauthorized"
        : statusCode === 500
          ? "Subscription check unavailable"
          : "Bad Request";

    return res.status(statusCode).json({ error: message });
  }
}