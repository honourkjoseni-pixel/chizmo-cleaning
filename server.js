const express = require('express');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
require('dotenv').config();

const { pool, initDB } = require('./db');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';
const ADMIN_INVITE_CODE = process.env.ADMIN_INVITE_CODE || 'CHIZMO2026';
const MAX_DAILY_BOOKINGS = 3;

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: Number(process.env.SMTP_PORT || 465) === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

async function sendBookingAlert(booking) {
  if (!process.env.RESEND_API_KEY) return;

  const recipients = (process.env.ADMIN_EMAILS || process.env.SMTP_USER || '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean);

  if (recipients.length === 0) return;

  const from = process.env.MAIL_FROM || 'Chizmo Cleaning Services <onboarding@resend.dev>';

  const formattedDate = new Date(booking.booking_date).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from,
      to: recipients,
      subject: `New Booking: ${booking.customer_name} (${formattedDate})`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;border:1px solid #d9e2ec;border-radius:8px;overflow:hidden">
          <div style="background:#0d47b8;color:#fff;padding:16px 20px;">
            <h2 style="margin:0;font-size:18px;">New Booking Request</h2>
          </div>
          <div style="padding:20px;color:#1f2933;">
            <p><strong>Customer:</strong> ${booking.customer_name}</p>
            <p><strong>Phone:</strong> ${booking.phone}</p>
            <p><strong>Email:</strong> ${booking.email || 'Not provided'}</p>
            <p><strong>Location (Blantyre):</strong> ${booking.location}</p>
            <p><strong>Service:</strong> ${booking.service_name}</p>
            <p><strong>Booking Date:</strong> ${formattedDate}</p>
            <p><strong>Notes:</strong> ${booking.notes || 'None'}</p>
            <p><strong>Status:</strong> Pending Approval</p>
          </div>
        </div>
      `
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend ${res.status}: ${errText}`);
  }
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.admin = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function isValidDateStr(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const d = new Date(dateStr + 'T12:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === dateStr;
}

function nextDayFrom(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// ---------- PUBLIC ROUTES ----------
app.get('/api/services', async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM services ORDER BY id ASC');
  res.json(rows);
});

app.get('/api/announcements', async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM announcements WHERE active = TRUE ORDER BY created_at DESC'
  );
  res.json(rows);
});

app.get('/api/reviews', async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM reviews ORDER BY created_at DESC');
  res.json(rows);
});

app.post('/api/reviews', async (req, res) => {
  const { customer_name, rating, comment } = req.body;
  const r = Number(rating);
  if (!customer_name || !comment || r < 1 || r > 5) {
    return res.status(400).json({ error: 'Please provide name, rating (1-5), and comment.' });
  }
  const { rows } = await pool.query(
    'INSERT INTO reviews (customer_name, rating, comment) VALUES ($1, $2, $3) RETURNING *',
    [customer_name.trim(), r, comment.trim()]
  );
  res.status(201).json(rows[0]);
});

app.get('/api/availability', async (req, res) => {
  const { date } = req.query;
  if (!date || !isValidDateStr(date)) {
    return res.status(400).json({ error: 'Please provide a valid booking date (YYYY-MM-DD).' });
  }
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM bookings
     WHERE booking_date = $1 AND status IN ('pending', 'approved')`,
    [date]
  );
  const count = rows[0].count;
  if (count < MAX_DAILY_BOOKINGS) {
    return res.json({ date, count, available: true, remaining: MAX_DAILY_BOOKINGS - count });
  }
  let candidate = nextDayFrom(date);
  for (let i = 0; i < 365; i++) {
    const check = await pool.query(
      `SELECT COUNT(*)::int AS count FROM bookings
       WHERE booking_date = $1 AND status IN ('pending', 'approved')`,
      [candidate]
    );
    if (check.rows[0].count < MAX_DAILY_BOOKINGS) {
      return res.json({ date, count, available: false, nextAvailable: candidate });
    }
    candidate = nextDayFrom(candidate);
  }
  res.json({ date, count, available: false, nextAvailable: null });
});

app.post('/api/bookings', async (req, res) => {
  const { customer_name, phone, email, location, service_name, booking_date, notes } = req.body;
  if (!customer_name || !phone || !location || !service_name || !booking_date) {
    return res.status(400).json({ error: 'Please fill in all required fields.' });
  }
  if (!isValidDateStr(booking_date)) {
    return res.status(400).json({ error: 'Please select a valid booking date.' });
  }
  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM bookings
     WHERE booking_date = $1 AND status IN ('pending', 'approved')`,
    [booking_date]
  );
  if (countRows[0].count >= MAX_DAILY_BOOKINGS) {
    let next = nextDayFrom(booking_date);
    for (let i = 0; i < 365; i++) {
      const check = await pool.query(
        `SELECT COUNT(*)::int AS count FROM bookings
         WHERE booking_date = $1 AND status IN ('pending', 'approved')`,
        [next]
      );
      if (check.rows[0].count < MAX_DAILY_BOOKINGS) break;
      next = nextDayFrom(next);
    }
    return res.status(409).json({
      error: `That date is fully booked (${MAX_DAILY_BOOKINGS}/${MAX_DAILY_BOOKINGS}). Next available date is ${next}.`,
      nextAvailable: next
    });
  }

  const { rows } = await pool.query(
    `INSERT INTO bookings (customer_name, phone, email, location, service_name, booking_date, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [customer_name.trim(), phone.trim(), email ? email.trim() : null, location.trim(), service_name, booking_date, notes || '']
  );

  try {
    await sendBookingAlert(rows[0]);
  } catch (err) {
    console.error('Email alert failed:', err.message);
  }

  res.status(201).json(rows[0]);
});

// ---------- ADMIN AUTH ROUTES ----------
app.post('/api/admin/register', async (req, res) => {
  const { full_name, email, password, invite_code } = req.body;
  if (invite_code !== ADMIN_INVITE_CODE) {
    return res.status(403).json({ error: 'Invalid admin invite code.' });
  }
  if (!full_name || !email || !password || password.length < 6) {
    return res.status(400).json({ error: 'Full name, valid email, and password (6+ chars) required.' });
  }
  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      'INSERT INTO admins (full_name, email, password_hash) VALUES ($1,$2,$3) RETURNING id, full_name, email',
      [full_name.trim(), email.trim().toLowerCase(), hash]
    );
    res.status(201).json({ admin: rows[0] });
  } catch {
    res.status(409).json({ error: 'An admin with that email already exists.' });
  }
});

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  const { rows } = await pool.query('SELECT * FROM admins WHERE email = $1', [
    (email || '').trim().toLowerCase()
  ]);
  const admin = rows[0];
  if (!admin || !(await bcrypt.compare(password || '', admin.password_hash))) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  const token = jwt.sign({ id: admin.id, name: admin.full_name, email: admin.email }, JWT_SECRET, {
    expiresIn: '7d'
  });
  res.json({ token, admin: { id: admin.id, name: admin.full_name, email: admin.email } });
});

// ---------- PROTECTED ADMIN ROUTES ----------
app.get('/api/admin/bookings', authRequired, async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM bookings ORDER BY booking_date ASC, created_at DESC'
  );
  res.json(rows);
});

app.patch('/api/admin/bookings/:id', authRequired, async (req, res) => {
  const { status } = req.body;
  if (!['pending', 'approved', 'rejected', 'completed'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const { rows } = await pool.query(
    'UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *',
    [status, req.params.id]
  );
  res.json(rows[0]);
});

app.delete('/api/admin/bookings/:id', authRequired, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM bookings WHERE id = $1', [req.params.id]);
  if (rowCount === 0) {
    return res.status(404).json({ error: 'Booking not found' });
  }
  res.json({ ok: true });
});

app.put('/api/admin/services/:id', authRequired, async (req, res) => {
  const { name, min_price, max_price } = req.body;
  const { rows } = await pool.query(
    'UPDATE services SET name=$1, min_price=$2, max_price=$3, updated_at=NOW() WHERE id=$4 RETURNING *',
    [name.trim(), Number(min_price), Number(max_price), req.params.id]
  );
  res.json(rows[0]);
});

app.post('/api/admin/services', authRequired, async (req, res) => {
  const { name, min_price, max_price } = req.body;
  if (!name || !name.trim() || min_price === '' || max_price === '') {
    return res.status(400).json({ error: 'Service name, min price, and max price are required.' });
  }
  const min = Number(min_price);
  const max = Number(max_price);
  if (Number.isNaN(min) || Number.isNaN(max) || min < 0 || max < min) {
    return res.status(400).json({ error: 'Please enter valid min and max prices (max >= min).' });
  }
  const { rows } = await pool.query(
    'INSERT INTO services (name, min_price, max_price) VALUES ($1, $2, $3) RETURNING *',
    [name.trim(), min, max]
  );
  res.status(201).json(rows[0]);
});

app.post('/api/admin/announcements', authRequired, async (req, res) => {
  const { title, body } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'Title and message required.' });
  const { rows } = await pool.query(
    'INSERT INTO announcements (title, body) VALUES ($1,$2) RETURNING *',
    [title.trim(), body.trim()]
  );
  res.status(201).json(rows[0]);
});

app.delete('/api/admin/announcements/:id', authRequired, async (req, res) => {
  await pool.query('DELETE FROM announcements WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/admin/reviews/:id', authRequired, async (req, res) => {
  await pool.query('DELETE FROM reviews WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
initDB()
  .then(() => app.listen(PORT, () => console.log(`Chizmo server running on port ${PORT}`)))
  .catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });