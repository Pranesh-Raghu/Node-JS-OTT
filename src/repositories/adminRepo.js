const { pool } = require('../db/pool').default;

async function findByUsername(username) {
    const [rows] = await pool.execute('SELECT * FROM admins WHERE username = ?', [username]);
    return rows[0] || null;
}

module.exports = { findByUsername };
