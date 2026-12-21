import { getAdminDb, cors } from '../lib/_admin.js';

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  // دعم check-slot المدمج عبر POST (أو checkSlot=1)
  if (req.method === 'POST' || req.query?.checkSlot === '1') {
    const body = req.body || {};
    const salonId = body.salonId || req.query?.salonId;
    const date = body.date || req.query?.date;
    const time = body.time ?? req.query?.time;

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

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const db = getAdminDb();
    const { salonId, userId, status } = req.query || {};
    let q = db.collection('bookings');
    if (salonId) q = q.where('salonId', '==', salonId);
    if (userId) q = q.where('userId', '==', userId);
    if (status) q = q.where('status', '==', status);

    const snap = await q.get();
    const bookings = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.status(200).json({ bookings });
  } catch (error) {
    console.error('get-bookings error:', error.message);
    return res.status(500).json({ error: 'خطأ في جلب الحجوزات' });
  }
}