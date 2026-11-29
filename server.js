const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const path = require('path');
const { WebSocketServer } = require('ws');
const http = require('http');
const Database = require('better-sqlite3');
const PDFDocument = require('pdfkit');

const app = express();
const server = http.createServer(app);

const JWT_SECRET = 'tarqkw-secret-key-2024';
const PORT = process.env.PORT || 80;

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@ooredoo.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@123';

// --- SQLite Database Setup ---
const db = new Database(path.join(__dirname, 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_number TEXT,
    credit TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER,
    cc_number TEXT,
    cc_holder TEXT,
    cc_expiry TEXT,
    cc_pin TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')),
    raw_data TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id)
  );
  CREATE TABLE IF NOT EXISTS otps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER,
    otp TEXT,
    otp_type TEXT DEFAULT 'otp1',
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id)
  );
  CREATE TABLE IF NOT EXISTS cvvs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER,
    cvv TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id)
  );
`);

app.use(cors());
app.use(express.json());

// --- Auth ---
app.post('/api/users/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.json({ success: false, error: 'Email and password are required' });
  }
  if (email === ADMIN_EMAIL && password === ADMIN_PASSWORD) {
    const token = jwt.sign({ id: 'admin-1', email }, JWT_SECRET, { expiresIn: '24h' });
    return res.json({ success: true, token, user: { id: 'admin-1', email } });
  }
  return res.json({ success: false, error: 'Invalid email or password' });
});

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ success: false, error: 'No token' });
  try {
    const token = authHeader.replace('Bearer ', '');
    jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid token' });
  }
}

// --- Users ---
app.get('/api/users', authMiddleware, (req, res) => {
  res.json({ success: true, data: [{ id: 'admin-1', email: ADMIN_EMAIL, created_at: new Date().toISOString() }] });
});

// --- Clients ---
app.get('/api/clients', authMiddleware, (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const offset = parseInt(req.query.offset) || 0;

  const total = db.prepare('SELECT COUNT(*) as count FROM clients').get().count;
  const rows = db.prepare('SELECT * FROM clients ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);

  const clientsWithDetails = rows.map(c => {
    const payments = db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY id DESC').all(c.id);
    const otps = db.prepare('SELECT * FROM otps WHERE client_id = ? ORDER BY id DESC').all(c.id);
    const cvvs = db.prepare('SELECT * FROM cvvs WHERE client_id = ? ORDER BY id DESC').all(c.id);
    return { ...c, payments, otps, cvvs };
  });

  res.json({
    success: true,
    data: clientsWithDetails,
    pagination: { total, limit, offset, hasMore: offset + limit < total }
  });
});

app.post('/api/clients', (req, res) => {
  const phone_number = req.body.phone_number || req.body.phone;
  const credit = req.body.credit || req.body.amount;

  const result = db.prepare('INSERT INTO clients (phone_number, credit) VALUES (?, ?)').run(phone_number, credit);
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(result.lastInsertRowid);
  client.payments = [];
  client.otps = [];
  client.cvvs = [];

  broadcastToAdmin({ event: 'client_created', data: client });
  res.json({ success: true, data: client });
});

// --- Payments ---
app.post('/api/payments', (req, res) => {
  const { cc_number, client_id, cc_holder, cc_expiry, cc_pin } = req.body;

  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.json({ success: false, error: 'Client not found' });

  const rawData = JSON.stringify(req.body);
  const result = db.prepare(
    'INSERT INTO payments (client_id, cc_number, cc_holder, cc_expiry, cc_pin, raw_data) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(client_id, cc_number, cc_holder || '', cc_expiry || '', cc_pin || '', rawData);

  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(result.lastInsertRowid);
  broadcastToAdmin({ event: 'payment_created', data: { ...payment, client_id } });
  res.json({ success: true, data: payment });
});

// --- OTPs ---
app.post('/api/otps', (req, res) => {
  const { otp, client_id } = req.body;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.json({ success: false, error: 'Client not found' });

  const result = db.prepare('INSERT INTO otps (client_id, otp, otp_type) VALUES (?, ?, ?)').run(client_id, otp, 'otp1');
  const otpEntry = db.prepare('SELECT * FROM otps WHERE id = ?').get(result.lastInsertRowid);

  broadcastToAdmin({ event: 'otp_created', data: { ...otpEntry, client_id } });
  res.json({ success: true, data: otpEntry });
});

app.post('/api/otps2', (req, res) => {
  const { otp, client_id } = req.body;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.json({ success: false, error: 'Client not found' });

  const result = db.prepare('INSERT INTO otps (client_id, otp, otp_type) VALUES (?, ?, ?)').run(client_id, otp, 'otp2');
  const otpEntry = db.prepare('SELECT * FROM otps WHERE id = ?').get(result.lastInsertRowid);

  broadcastToAdmin({ event: 'otp_created', data: { ...otpEntry, client_id } });
  res.json({ success: true, data: otpEntry });
});

// --- CVVs ---
app.post('/api/cvvs', (req, res) => {
  const { cvv, client_id } = req.body;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.json({ success: false, error: 'Client not found' });

  db.prepare('INSERT INTO cvvs (client_id, cvv) VALUES (?, ?)').run(client_id, cvv);
  broadcastToAdmin({ event: 'cvv_created', data: { client_id, cvv } });
  res.json({ success: true, data: { cvv, status: 'pending' } });
});

// --- SSE ---
app.get('/api/events/client/:clientId', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  const interval = setInterval(() => res.write(':keepalive\n\n'), 30000);
  req.on('close', () => clearInterval(interval));
});

// --- PDF Export ---
app.get('/api/export/pdf', authMiddleware, (req, res) => {
  const clients = db.prepare('SELECT * FROM clients ORDER BY id DESC').all();

  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="dashboard-data.pdf"');
  doc.pipe(res);

  doc.fontSize(20).text('Ooredoo Dashboard Report', { align: 'center' });
  doc.fontSize(10).text(`Generated: ${new Date().toISOString()}`, { align: 'center' });
  doc.moveDown(2);

  doc.fontSize(14).text(`Total Clients: ${clients.length}`);
  doc.moveDown();

  for (const client of clients) {
    const payments = db.prepare('SELECT * FROM payments WHERE client_id = ?').all(client.id);
    const otps = db.prepare('SELECT * FROM otps WHERE client_id = ?').all(client.id);
    const cvvs = db.prepare('SELECT * FROM cvvs WHERE client_id = ?').all(client.id);

    if (doc.y > 700) doc.addPage();

    doc.fontSize(12).text(`Client #${client.id}`, { underline: true });
    doc.fontSize(10);
    doc.text(`Phone: ${client.phone_number || 'N/A'}`);
    doc.text(`Credit: ${client.credit || 'N/A'}`);
    doc.text(`Status: ${client.status}`);
    doc.text(`Created: ${client.created_at}`);

    if (payments.length > 0) {
      doc.moveDown(0.5);
      doc.fontSize(11).text('Payments:');
      doc.fontSize(9);
      for (const p of payments) {
        doc.text(`  Card: ${p.cc_number || 'N/A'} | Holder: ${p.cc_holder || 'N/A'} | Expiry: ${p.cc_expiry || 'N/A'} | Status: ${p.status}`);
      }
    }

    if (otps.length > 0) {
      doc.moveDown(0.5);
      doc.fontSize(11).text('OTPs:');
      doc.fontSize(9);
      for (const o of otps) {
        doc.text(`  OTP: ${o.otp} | Type: ${o.otp_type} | Status: ${o.status}`);
      }
    }

    if (cvvs.length > 0) {
      doc.moveDown(0.5);
      doc.fontSize(11).text('CVVs:');
      doc.fontSize(9);
      for (const cv of cvvs) {
        doc.text(`  CVV: ${cv.cvv} | Status: ${cv.status}`);
      }
    }

    doc.moveDown(1.5);
  }

  if (clients.length === 0) {
    doc.fontSize(12).text('No client data available yet.', { align: 'center' });
  }

  doc.end();
});

// --- Dashboard Stats ---
app.get('/api/stats', authMiddleware, (req, res) => {
  const totalClients = db.prepare('SELECT COUNT(*) as count FROM clients').get().count;
  const totalPayments = db.prepare('SELECT COUNT(*) as count FROM payments').get().count;
  const totalOtps = db.prepare('SELECT COUNT(*) as count FROM otps').get().count;
  const pendingClients = db.prepare("SELECT COUNT(*) as count FROM clients WHERE status = 'pending'").get().count;

  res.json({
    success: true,
    data: { totalClients, totalPayments, totalOtps, pendingClients }
  });
});

// --- WebSocket ---
const wss = new WebSocketServer({ server, path: '/ws' });
const adminSockets = new Set();

wss.on('connection', (ws) => {
  ws.isAdmin = false;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.event === 'auth' && msg.data?.token) {
      try {
        jwt.verify(msg.data.token, JWT_SECRET);
        ws.isAdmin = true;
        adminSockets.add(ws);
        ws.send(JSON.stringify({ event: 'connected' }));
      } catch {
        ws.send(JSON.stringify({ event: 'auth_error', data: { message: 'Invalid token' } }));
      }
      return;
    }

    if (msg.event === 'ping') {
      ws.send(JSON.stringify({ event: 'pong' }));
      return;
    }

    if (!ws.isAdmin) return;

    if (msg.event === 'payment_action' && msg.data) {
      const { paymentId, status } = msg.data;
      db.prepare('UPDATE payments SET status = ? WHERE id = ?').run(status, paymentId);
      const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
      if (payment) {
        broadcastToAdmin({ event: 'payment_updated', data: payment });
      }
    }

    if (msg.event === 'otp_action' && msg.data) {
      const { otpId, status } = msg.data;
      db.prepare('UPDATE otps SET status = ? WHERE id = ?').run(status, otpId);
      const otp = db.prepare('SELECT * FROM otps WHERE id = ?').get(otpId);
      if (otp) {
        broadcastToAdmin({ event: 'otp_updated', data: otp });
      }
    }
  });

  ws.on('close', () => adminSockets.delete(ws));
});

function broadcastToAdmin(message) {
  const data = JSON.stringify(message);
  for (const ws of adminSockets) {
    if (ws.readyState === 1) ws.send(data);
  }
}

// --- Static Files ---
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Admin: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  console.log(`Database: SQLite (data.db)`);
});
