const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      full_name VARCHAR(120) NOT NULL,
      email VARCHAR(160) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS services (
      id SERIAL PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      min_price INTEGER NOT NULL,
      max_price INTEGER NOT NULL,
      updated_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      customer_name VARCHAR(120) NOT NULL,
      phone VARCHAR(40) NOT NULL,
      email VARCHAR(160),
      location VARCHAR(200) NOT NULL,
      service_name VARCHAR(150) NOT NULL,
      booking_date DATE NOT NULL,
      notes TEXT,
      status VARCHAR(20) DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS announcements (
      id SERIAL PRIMARY KEY,
      title VARCHAR(150) NOT NULL,
      body TEXT NOT NULL,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      customer_name VARCHAR(120) NOT NULL,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM services');
  if (rows[0].count === 0) {
    const defaultServices = [
      ['Window Cleaning', 15000, 60000],
      ['Curtain (per drop) Cleaning', 5000, 15000],
      ['Sofa Cleaning', 45000, 90000],
      ['Carpet Cleaning', 15000, 50000],
      ['Dining Chair Cleaning', 20000, 70000],
      ['Laundry & General Washing', 20000, 80000],
      ['House Make over', 100000, 500000],
      ['Bed Cleaning', 45000, 100000],
      ['Landscaping Services', 100000, 400000],
      ['Fumigation Services', 120000, 450000]
    ];
    for (const [name, minP, maxP] of defaultServices) {
      await pool.query(
        'INSERT INTO services (name, min_price, max_price) VALUES ($1, $2, $3)',
        [name, minP, maxP]
      );
    }
  }
}

module.exports = { pool, initDB };