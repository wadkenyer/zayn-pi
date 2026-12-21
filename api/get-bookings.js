// api/get-bookings.js — جلب الحجوزات + التحقق من توفر وقت الحجز (checkSlot=1)
import { getAdminDb, cors } from '../lib/_admin.js';

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const query = req.query || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // 1) مسار check-slot المدمج
  const isCheckSlot =
    query.checkSlot === '1' ||
    (req.method === 'POST' && !body.username && !body.type && (body.salonId || query.salonId || body.date || query.date));

  if (isCheckSlot) {
    if (!['POST', 'GET'].includes(req.method)) {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const salonId = body.salonId || query.salonId;
    const date = body.date || query.date;
    const time = body.time ?? query.time;

    if (!salonId || !date) {
      return res.status(400).json({ error: 'salonId و date مطلوبة' });
    }

    try {
      const db = getAdminDb();

      if (!time || time === '*') {
        const snap = await db.collection('bookings')
          .where('salonId', '==', salonId)
          .where('dateTime', '>=', `${date} 00:00`)
          .where('dateTime', '<=', `${date} 99:99`)
          .get();

        const bookedTimes = snap.docs
          .filter(d => !['cancelled', 'rejected'].includes(d.data().status))
          .map(d => (d.data().dateTime || '').split(' ')[1])
          .filter(Boolean);

        return res.status(200).json({ bookedTimes });
      }

      const snap = await db.collection('bookings')
        .where('salonId', '==', salonId)
        .where('dateTime', '==', `${date} ${time}`)
        .get();

      const isBooked = snap.docs.some(d => !['cancelled', 'rejected'].includes(d.data().status));
      return res.status(200).json({
        available: !isBooked,
        message: isBooked ? 'هذا الوقت محجوز مسبقاً' : 'الوقت متاح'
      });
    } catch (error) {
      console.error('check-slot error:', error.message);
      return res.status(500).json({ error: 'خطأ في التحقق من الوقت' });
    }
  }

  // 2) مسار جلب الحجوزات الأصلي عبر POST (username + type)
  if (req.method === 'POST') {
    const { username, type } = body;
    if (!username || !type) {
      return res.status(400).json({ error: 'username و type مطلوبان' });
    }

    try {
      const db = getAdminDb();
      let q = db.collection('bookings');

      if (type === 'user') {
        q = q.where('user', '==', username);
      } else if (type === 'salon') {
        q = q.where('salonId', '==', username);
      } else if (type === 'salon-pending') {
        q = q.where('salonId', '==', username).where('status', '==', 'pending');
      } else {
        return res.status(400).json({ error: 'type غير صحيح' });
      }

      const snap = await q.get();
      const bookings = snap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          ...data,
          createdAt: data.createdAt?.toDate?.()?.toISOString() || null
        };
      });

      return res.status(200).json({ success: true, bookings });
    } catch (error) {
      console.error('get-bookings error:', error.message);
      return res.status(500).json({ error: error.message });
    }
  }

  // 3) استعلام GET اختياري متوافق مع النسخة المدمجة
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const db = getAdminDb();
    let q = db.collection('bookings');
    if (query.salonId) q = q.where('salonId', '==', query.salonId);
    if (query.userId) q = q.where('userId', '==', query.userId);
    if (query.status) q = q.where('status', '==', query.status);

    const snap = await q.get();
    const bookings = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.status(200).json({ bookings });
  } catch (error) {
    console.error('get-bookings error:', error.message);
    return res.status(500).json({ error: 'خطأ في جلب الحجوزات' });
  }
}