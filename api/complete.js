// api/complete.js
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from '../lib/_admin.js';

function getBearerToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  if (authHeader.startsWith('Bearer ')) return authHeader;
  const xToken = req.headers['x-pi-token'];
  if (typeof xToken === 'string' && xToken.trim()) return `Bearer ${xToken.trim()}`;
  return '';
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

  await db.collection('transactions').doc(paymentId).set({
    paymentId,
    txid,
    amount,
    userUid,
    status: 'orphan',
    source: 'reconcile',
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  return { bookingExists: false, recorded: 'orphan' };
}

async function markCancelled(payment) {
  const db = getAdminDb();
  const paymentId = payment.identifier;
  await db.collection('transactions').doc(paymentId).set({
    paymentId,
    txid: payment.transaction?.txid || '',
    amount: Number(payment.amount || 0),
    userUid: payment.user_uid || '',
    status: 'cancelled',
    source: 'reconcile',
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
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
    console.error('PI_API_KEY missing');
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

    const bearer = getBearerToken(req);
    if (!bearer) {
      return res.status(401).json({ success: false, error: 'missing token' });
    }

    try {
      const meRes = await fetch('https://api.minepi.com/v2/me', {
        headers: { Authorization: bearer }
      });
      if (!meRes.ok) {
        return res.status(401).json({ success: false, error: 'bad token' });
      }
      const me = await meRes.json();

      const payRes = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}`, {
        headers: piHeaders
      });
      if (!payRes.ok) {
        return res.status(502).json({ success: false, error: 'pi lookup failed' });
      }
      const payment = await payRes.json();

      if (payment.user_uid !== me.uid) {
        return res.status(403).json({ success: false, error: 'not your payment' });
      }

      const status = payment.status || {};
      const txid = payment.transaction?.txid || '';

      if (status.developer_completed) {
        const bookingInfo = await ensureBookingOrOrphan(payment);
        return res.status(200).json({ success: true, result: 'already_completed', bookingInfo });
      }

      if (status.cancelled || status.user_cancelled) {
        await markCancelled(payment);
        return res.status(200).json({ success: true, result: 'cancelled' });
      }

      if (txid) {
        const compRes = await fetch(
          `https://api.minepi.com/v2/payments/${encodeURIComponent(payment.identifier)}/complete`,
          {
            method: 'POST',
            headers: piHeaders,
            body: JSON.stringify({ txid })
          }
        );
        if (!compRes.ok) {
          const details = await compRes.text();
          return res.status(502).json({ success: false, error: 'complete failed', details });
        }
        const bookingInfo = await ensureBookingOrOrphan(payment);
        return res.status(200).json({ success: true, result: 'completed', txid, bookingInfo });
      }

      const cancelRes = await fetch(
        `https://api.minepi.com/v2/payments/${encodeURIComponent(payment.identifier)}/cancel`,
        {
          method: 'POST',
          headers: piHeaders,
          body: '{}'
        }
      );
      if (!cancelRes.ok) {
        const details = await cancelRes.text();
        return res.status(502).json({ success: false, error: 'cancel failed', details });
      }
      await markCancelled(payment);
      return res.status(200).json({ success: true, result: 'cancelled' });
    } catch (error) {
      console.error('Server error in reconcile:', error.message);
      return res.status(500).json({ success: false, error: error.message });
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

    const data = await response.json();

    if (!response.ok) {
      console.error(`Pi complete failed [${response.status}]:`, data);
      return res.status(response.status).json({
        success: false,
        error: 'Pi API rejection',
        details: data
      });
    }

    return res.status(200).json({ success: true, paymentId, txid, data });

  } catch (error) {
    console.error('Server error in complete:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}