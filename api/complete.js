// api/complete.js
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from '../lib/_admin.js';

const FIVE_MIN_MS = 5 * 60 * 1000;

function extractToken(req) {
  const auth = req.headers.authorization || req.headers.Authorization || '';
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7).trim()) {
    return auth.trim();
  }
  const xToken = req.headers['x-pi-token'];
  if (typeof xToken === 'string' && xToken.trim()) {
    return `Bearer ${xToken.trim()}`;
  }
  return '';
}

async function createTxDocIfAbsent(db, docId, payload) {
  const ref = db.collection('transactions').doc(docId);
  try {
    await ref.create({
      ...payload,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { created: true };
  } catch (err) {
    const isAlreadyExists = err?.code === 6 || /already exists/i.test(err?.message || '');
    if (isAlreadyExists) return { created: false, duplicate: true };
    throw err;
  }
}

async function ensureBookingOrOrphan(payment) {
  const db = getAdminDb();
  const paymentId = payment.identifier;
  const txid = payment.transaction?.txid || '';
  const amount = Number(payment.amount || 0);
  const userUid = payment.user_uid || '';

  const existing = await db
    .collection('bookings')
    .where('paymentId', '==', paymentId)
    .limit(1)
    .get();

  if (!existing.empty) {
    return { bookingExists: true, bookingId: existing.docs[0].id };
  }

  const txResult = await createTxDocIfAbsent(db, paymentId, {
    paymentId,
    txid,
    amount,
    userUid,
    status: 'orphan',
    source: 'reconcile',
  });

  return { bookingExists: false, recorded: 'orphan', duplicate: Boolean(txResult.duplicate) };
}

async function markCancelled(payment) {
  const db = getAdminDb();
  const paymentId = payment.identifier;
  await createTxDocIfAbsent(db, paymentId, {
    paymentId,
    txid: payment.transaction?.txid || '',
    amount: Number(payment.amount || 0),
    userUid: payment.user_uid || '',
    status: 'cancelled',
    source: 'reconcile',
  });
}

async function fetchPayment(paymentId, piHeaders) {
  const r = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}`, {
    headers: piHeaders,
  });
  if (!r.ok) return null;
  return r.json();
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-pi-token');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const body = req.body || {};
  const PI_API_KEY = process.env.PI_API_KEY;
  if (!PI_API_KEY) {
    console.error('complete: PI_API_KEY missing');
    return res.status(500).json({ success: false, error: 'Server misconfiguration' });
  }

  const piHeaders = {
    'Authorization': `Key ${PI_API_KEY}`,
    'Content-Type': 'application/json',
  };

  if (body.action === 'reconcile') {
    const paymentId = body.paymentId;
    if (!paymentId) {
      return res.status(400).json({ success: false, error: 'paymentId required' });
    }

    const bearer = extractToken(req);
    if (!bearer) {
      console.warn('reconcile: 401 missing token');
      return res.status(401).json({ success: false, error: 'missing token' });
    }

    try {
      const meRes = await fetch('https://api.minepi.com/v2/me', {
        headers: { Authorization: bearer },
      });
      if (!meRes.ok) {
        console.warn('reconcile: 401 invalid token');
        return res.status(401).json({ success: false, error: 'bad token' });
      }
      const me = await meRes.json();

      const payment = await fetchPayment(paymentId, piHeaders);
      if (!payment) {
        return res.status(502).json({ success: false, error: 'pi lookup failed' });
      }

      if (payment.user_uid !== me.uid) {
        return res.status(403).json({ success: false, error: 'not your payment' });
      }

      const status = payment.status || {};
      const tx = payment.transaction || null;
      const txid = tx?.txid || '';
      const txVerified = Boolean(tx?.verified);

      // 1) developer_completed
      if (status.developer_completed) {
        const bookingInfo = await ensureBookingOrOrphan(payment);
        return res.status(200).json({ success: true, result: 'already_completed', bookingInfo });
      }

      // 2) cancelled / user_cancelled
      if (status.cancelled || status.user_cancelled) {
        await markCancelled(payment);
        return res.status(200).json({ success: true, result: 'cancelled' });
      }

      // 3) txid موجود
      if (txid) {
        if (!txVerified) {
          return res.status(200).json({ success: true, result: 'pending_retry' });
        }

        const compRes = await fetch(
          `https://api.minepi.com/v2/payments/${encodeURIComponent(payment.identifier)}/complete`,
          {
            method: 'POST',
            headers: piHeaders,
            body: JSON.stringify({ txid }),
          }
        );

        if (!compRes.ok) {
          const errText = await compRes.text();
          if (/already.?completed/i.test(errText)) {
            const latest = await fetchPayment(payment.identifier, piHeaders);
            if (latest?.status?.developer_completed) {
              const bookingInfo = await ensureBookingOrOrphan(latest);
              return res.status(200).json({ success: true, result: 'already_completed', bookingInfo });
            }
          }
          console.error('reconcile: complete failed', compRes.status);
          return res.status(502).json({ success: false, error: 'complete failed' });
        }

        const bookingInfo = await ensureBookingOrOrphan(payment);
        return res.status(200).json({ success: true, result: 'completed', txid, bookingInfo });
      }

      // 4) بلا txid: قيد العمر 5 دقائق قبل الإلغاء
      const createdAtMs = payment.created_at ? new Date(payment.created_at).getTime() : 0;
      if (createdAtMs && (Date.now() - createdAtMs) < FIVE_MIN_MS) {
        return res.status(200).json({ success: true, result: 'too_recent' });
      }

      const cancelRes = await fetch(
        `https://api.minepi.com/v2/payments/${encodeURIComponent(payment.identifier)}/cancel`,
        {
          method: 'POST',
          headers: piHeaders,
          body: '{}',
        }
      );
      if (!cancelRes.ok) {
        console.error('reconcile: cancel failed', cancelRes.status);
        return res.status(502).json({ success: false, error: 'cancel failed' });
      }

      await markCancelled(payment);
      return res.status(200).json({ success: true, result: 'cancelled' });
    } catch (error) {
      console.error('reconcile: unhandled error', error?.message || error);
      return res.status(500).json({ success: false, error: 'internal error' });
    }
  }

  const { paymentId, txid } = body;
  if (!paymentId || !txid) {
    return res.status(400).json({ success: false, error: 'paymentId and txid required' });
  }

  try {
    const response = await fetch(
      `https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`,
      {
        method: 'POST',
        headers: piHeaders,
        body: JSON.stringify({ txid }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      if (/already.?completed/i.test(errText)) {
        return res.status(200).json({ success: true, paymentId, txid, result: 'already_completed' });
      }
      console.error('complete: Pi rejected', response.status);
      return res.status(response.status).json({
        success: false,
        error: 'Pi API rejection',
      });
    }

    const data = await response.json();
    return res.status(200).json({ success: true, paymentId, txid, result: 'completed', hasData: Boolean(data) });
  } catch (error) {
    console.error('complete: unhandled error', error?.message || error);
    return res.status(500).json({ success: false, error: 'internal error' });
  }
}