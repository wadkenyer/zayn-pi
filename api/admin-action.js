import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from './_admin.js';

const ALLOWED_ACTIONS = new Set(['approve_salon', 'reject_salon', 'confirm_refund']);

function getAllowedAdminUids() {
  const raw = process.env.ADMIN_UID || '';
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const bodyToken = req.body?.accessToken;
  return typeof bodyToken === 'string' ? bodyToken.trim() : '';
}

async function verifyPiAccessToken(accessToken) {
  const res = await fetch('https://api.minepi.com/v2/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const profile = await res.json();
  return profile?.uid ? profile : null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method Not Allowed' });

  const adminUids = getAllowedAdminUids();
  if (adminUids.length === 0) {
    console.error('ADMIN_UID is not configured in environment variables');
    return res.status(500).json({ success: false, error: 'Server misconfiguration' });
  }

  const token = extractBearerToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'Missing access token' });

  let piUser;
  try {
    piUser = await verifyPiAccessToken(token);
  } catch (err) {
    console.error('Pi token verification failed:', err?.message || err);
    return res.status(401).json({ success: false, error: 'Token verification error' });
  }

  if (!piUser) return res.status(401).json({ success: false, error: 'Invalid access token' });

  const adminUid = String(piUser.uid);
  if (!adminUids.includes(adminUid)) {
    return res.status(403).json({ success: false, error: 'Forbidden: admin access required' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { action, salonId, bookingId, reason, refundRef } = body;

  if (!action || !ALLOWED_ACTIONS.has(action)) {
    return res.status(400).json({ success: false, error: 'Invalid or missing action' });
  }

  const db = getAdminDb();
  const nowField = FieldValue.serverTimestamp();

  try {
    if (action === 'approve_salon' || action === 'reject_salon') {
      if (!salonId || typeof salonId !== 'string') {
        return res.status(400).json({ success: false, error: 'salonId is required' });
      }
      if (action === 'reject_salon' && (!reason || !String(reason).trim())) {
        return res.status(400).json({ success: false, error: 'reason is required for rejection' });
      }

      const salonRef = db.collection('salons').doc(salonId.trim());
      const nextStatus = action === 'approve_salon' ? 'approved' : 'rejected';

      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(salonRef);
        if (!snap.exists) return { notFound: true };
        const current = snap.data() || {};
        if (current.status === nextStatus) return { alreadyInState: true, status: current.status };

        const updatePayload = { status: nextStatus, reviewedBy: adminUid, reviewedAt: nowField };
        if (nextStatus === 'approved') {
          updatePayload.approvedAt = nowField;
          updatePayload.rejectReason = FieldValue.delete();
        } else {
          updatePayload.rejectedAt = nowField;
          updatePayload.rejectReason = String(reason).trim();
        }

        tx.set(salonRef, updatePayload, { merge: true });
        const auditRef = db.collection('admin_audit_logs').doc();
        tx.set(auditRef, {
          action,
          targetCollection: 'salons',
          targetId: salonId.trim(),
          previousStatus: current.status || null,
          newStatus: nextStatus,
          reason: nextStatus === 'rejected' ? String(reason).trim() : null,
          adminUid,
          createdAt: nowField,
        });
        return { updated: true, status: nextStatus, auditId: auditRef.id };
      });

      if (result.notFound) return res.status(404).json({ success: false, error: 'Salon not found' });
      return res.status(200).json({ success: true, action, salonId: salonId.trim(), ...result });
    }

    if (!bookingId || typeof bookingId !== 'string') {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    const bookingRef = db.collection('bookings').doc(bookingId.trim());
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(bookingRef);
      if (!snap.exists) return { notFound: true };
      const current = snap.data() || {};
      if (current.refundStatus === 'completed') return { alreadyCompleted: true, refundStatus: 'completed' };

      const cleanRef = typeof refundRef === 'string' && refundRef.trim() ? refundRef.trim() : null;
      tx.set(
        bookingRef,
        {
          refundStatus: 'completed',
          refundedAt: nowField,
          refundedBy: adminUid,
          ...(cleanRef ? { refundRef: cleanRef } : {}),
        },
        { merge: true }
      );

      const auditRef = db.collection('admin_audit_logs').doc();
      tx.set(auditRef, {
        action: 'confirm_refund',
        targetCollection: 'bookings',
        targetId: bookingId.trim(),
        previousRefundStatus: current.refundStatus || null,
        refundStatus: 'completed',
        refundRef: cleanRef,
        adminUid,
        createdAt: nowField,
      });
      return { updated: true, refundStatus: 'completed', auditId: auditRef.id };
    });

    if (result.notFound) return res.status(404).json({ success: false, error: 'Booking not found' });
    return res.status(200).json({ success: true, action: 'confirm_refund', bookingId: bookingId.trim(), ...result });
  } catch (error) {
    console.error('admin-action error:', error?.message || error);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}