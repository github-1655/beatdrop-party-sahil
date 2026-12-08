require('dotenv').config();
const yts = require('yt-search');
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory store for active party rooms (resets on server restart)
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

// Initialize Razorpay (only if keys are provided)
let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

// Initialize Nodemailer transporter
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_APP_PASSWORD,
  },
});

// --- PARTY ROOMS & QUEUE ENDPOINTS ---

// 1. Create a new party room
app.post('/api/rooms', (req, res) => {
  const code = generateRoomCode();
  rooms.set(code, {
    code,
    createdAt: Date.now(),
    queue: [],
    currentTrack: null,
  });
  res.status(201).json({ code });
});

// 2. Get room details & queue
app.get('/api/rooms/:code', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found' });
  }
  res.json(room);
});

// 3. Add a YouTube track to the room queue
app.post('/api/rooms/:code/queue', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found' });
  }

  const { videoId, title, addedBy } = req.body;
  if (!videoId || !title) {
    return res.status(400).json({ error: 'videoId and title are required' });
  }

  const track = {
    id: crypto.randomUUID(),
    videoId,
    title,
    addedBy: addedBy || 'Guest',
    votes: 1,
    addedAt: Date.now(),
  };

  room.queue.push(track);
  res.status(201).json({ track, queue: room.queue });
});

// 4. Upvote a track in the queue
app.post('/api/rooms/:code/vote', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found' });
  }

  const { trackId } = req.body;
  const track = room.queue.find((t) => t.id === trackId);
  if (!track) {
    return res.status(404).json({ error: 'Track not found in queue' });
  }

  track.votes += 1;
  room.queue.sort((a, b) => b.votes - a.votes || a.addedAt - b.addedAt);
  res.json({ queue: room.queue });
});

// --- RAZORPAY PRO PASS ENDPOINTS ---

// 5. Create Razorpay Order
app.post('/api/payment/order', async (req, res) => {
  if (!razorpay) {
    return res.status(503).json({ error: 'Razorpay is not configured on the server' });
  }

  const { plan } = req.body; // 'weekend' or 'monthly'
  const amount = plan === 'monthly' ? 14900 : 4900; // Amount in paise (₹149 or ₹49)

  try {
    const order = await razorpay.orders.create({
      amount,
      currency: 'INR',
      receipt: `beatdrop_${Date.now()}`,
    });
    res.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    console.error('Razorpay order error:', err);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
});

// 6. Verify Razorpay Payment Signature
app.post('/api/payment/verify', (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing payment verification details' });
  }

  const generatedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (generatedSignature === razorpay_signature) {
    res.json({ verified: true, proUnlocked: true });
  } else {
    res.status(400).json({ verified: false, error: 'Invalid payment signature' });
  }
});

// --- CONTACT FORM ENDPOINT ---

// 7. Send Contact Form Email
app.post('/api/contact', async (req, res) => {
  const { name, email, message } = req.body;
  if (!name || !email || !message) {
    return res.status(400).json({ error: 'All fields are required' });
  }

  if (!process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) {
    return res.status(503).json({ error: 'Email service is not configured on the server' });
  }

  try {
    await transporter.sendMail({
      from: `"BEATDROP.PARTY Contact" <${process.env.EMAIL_USER}>`,
      to: process.env.EMAIL_USER,
      replyTo: email,
      subject: `New Message from ${name} - BEATDROP.PARTY`,
      text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}`,
    });
    res.json({ success: true, message: 'Email sent successfully' });
  } catch (err) {
    console.error('Email error:', err);
    res.status(500).json({ error: 'Failed to send email' });
  }
});

// Fallback to serve index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) return res.status(400).json({ error: 'Missing query' });

    // Adding "lyrical" or "audio" helps avoid label embed blocks on official videos
    const result = await yts(`${query} audio`);
    const topVideo = result.videos[0];

    if (!topVideo) return res.status(404).json({ error: 'No results found' });

    res.json({
      id: topVideo.videoId,
      title: topVideo.title,
      author: topVideo.author.name
    });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

app.listen(PORT, () => {
  console.log(`BEATDROP.PARTY server running on http://localhost:${PORT}`);
});
