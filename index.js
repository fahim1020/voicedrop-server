require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  }
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

// Serve static uploaded audio files
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

// Routes Configuration
const setupRoutes = require('./routes');
const { router, deleteAudioFile } = setupRoutes(io);
app.use('/api', router);

// Models
const { User, Message } = require('./models');

// Connect to MongoDB
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/voicedrop';
mongoose.connect(mongoUri)
  .then(async () => {
    console.log('Connected to MongoDB successfully!');
    // Reset all users offline on server start
    await User.updateMany({}, { $set: { isOnline: false } });
    await bootstrapAdmin();
    startCleanupScheduler();
  })
  .catch((err) => {
    console.error('MongoDB connection error:', err);
  });

// Bootstrap Default Admin Account
async function bootstrapAdmin() {
  try {
    const adminUser = await User.findOne({ role: 'admin' });
    if (!adminUser) {
      const cleanUsername = 'voiceadmin';
      const defaultAdmin = new User({
        _id: cleanUsername,
        username: 'VoiceAdmin',
        role: 'admin',
        isActive: true,
        createdAt: new Date(),
        lastSeen: new Date(),
      });
      await defaultAdmin.save();
      console.log('Default admin "VoiceAdmin" bootstrapped successfully!');
    } else {
      console.log(`Admin account already exists: @${adminUser.username}`);
    }
  } catch (err) {
    console.error('Error bootstrapping admin user:', err);
  }
}

// Scheduled Message Cleanup Scheduler (runs every 30 seconds)
function startCleanupScheduler() {
  setInterval(async () => {
    try {
      const now = new Date();
      const expiredMessages = await Message.find({ expiresAt: { $lt: now } });
      if (expiredMessages.length > 0) {
        console.log(`Running cleanup: Found ${expiredMessages.length} expired voice messages.`);
        for (const msg of expiredMessages) {
          // 1. Delete physical file
          deleteAudioFile(msg.audioUrl);
          // 2. Delete message doc
          await Message.findByIdAndDelete(msg._id);
          // 3. Notify clients
          io.to(msg.senderId).emit('message:deleted', { id: msg.id });
          io.to(msg.receiverId).emit('message:deleted', { id: msg.id });
        }
        console.log('Cleanup cycle finished.');
      }
    } catch (err) {
      console.error('Error in cleanup scheduler:', err);
    }
  }, 30000); // 30 seconds
}

// Real-time Presence Handler
async function updateUserPresence(userId, isOnline) {
  try {
    const user = await User.findById(userId.trim().toLowerCase());
    if (user) {
      user.isOnline = isOnline;
      user.lastSeen = isOnline ? new Date() : new Date(Date.now() - 6 * 60 * 1000); // Backdate lastSeen if disconnected to show offline immediately
      await user.save();
      io.emit('user:status', { userId: user.id, lastSeen: user.lastSeen, isOnline: user.isOnline });
    }
  } catch (err) {
    console.error(`Error updating presence for ${userId}:`, err);
  }
}

// Socket.io connection lifecycle logic
io.on('connection', (socket) => {
  const userId = socket.handshake.query.userId?.trim().toLowerCase();
  
  if (userId) {
    socket.join(userId);
    console.log(`Socket connection: User [${userId}] joined room. Socket ID: ${socket.id}`);
    updateUserPresence(userId, true);
  }

  socket.on('disconnect', () => {
    if (userId) {
      console.log(`Socket disconnection: User [${userId}]. Socket ID: ${socket.id}`);
      updateUserPresence(userId, false);
    }
  });
});

// Start the server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`VoiceDrop server is running on port ${PORT}`);
});
