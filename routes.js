const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { User, Message } = require('./models');

// Configure Multer for local disk storage
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    // Generate a unique filename using timestamp and a random number
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// Helper function to delete local audio file from URL
function deleteAudioFile(audioUrl) {
  try {
    const filename = path.basename(audioUrl);
    const filePath = path.join(__dirname, 'uploads', filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`Deleted file: ${filePath}`);
    } else {
      console.log(`File not found on disk: ${filePath}`);
    }
  } catch (err) {
    console.error(`Error deleting file for URL ${audioUrl}:`, err);
  }
}

module.exports = function(io) {
  const router = express.Router();

  // 1. POST /api/auth/login
  router.post('/auth/login', async (req, res) => {
    try {
      const username = req.body.username?.trim().toLowerCase();
      if (!username) {
        return res.status(400).json({ error: 'Username is required.' });
      }

      const user = await User.findById(username);
      if (!user) {
        return res.status(404).json({ error: `User '${req.body.username}' does not exist.` });
      }

      if (!user.isActive) {
        return res.status(403).json({ error: 'This account is inactive.' });
      }

      // Update lastSeen
      user.lastSeen = new Date();
      await user.save();

      // Broadcast status update
      io.emit('user:status', { userId: user.id, lastSeen: user.lastSeen });

      res.status(200).json(user);
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  // 2. POST /api/auth/logout
  router.post('/auth/logout', async (req, res) => {
    try {
      const username = req.body.username?.trim().toLowerCase();
      if (username) {
        const user = await User.findById(username);
        if (user) {
          user.lastSeen = new Date();
          await user.save();
          // Broadcast status update
          io.emit('user:status', { userId: user.id, lastSeen: user.lastSeen });
        }
      }
      res.status(200).json({ message: 'Logged out successfully.' });
    } catch (err) {
      console.error('Logout error:', err);
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  // 3. GET /api/users
  router.get('/users', async (req, res) => {
    try {
      const users = await User.find({}).sort({ createdAt: -1 });
      res.status(200).json(users);
    } catch (err) {
      console.error('Get users error:', err);
      res.status(500).json({ error: 'Failed to fetch users.' });
    }
  });

  // 4. POST /api/users (Create User - Admin Only functionally, but open endpoint for app)
  router.post('/users', async (req, res) => {
    try {
      const { username, role } = req.body;
      const cleanUsername = username?.trim().toLowerCase();
      if (!cleanUsername) {
        return res.status(400).json({ error: 'Username is required.' });
      }

      const existingUser = await User.findById(cleanUsername);
      if (existingUser) {
        return res.status(409).json({ error: `Username '${username}' is already taken.` });
      }

      const newUser = new User({
        _id: cleanUsername,
        username: username.trim(),
        role: role || 'user',
        isActive: true,
        createdAt: new Date(),
        lastSeen: new Date(),
      });

      await newUser.save();

      // Broadcast user created event
      io.emit('user:created', newUser);

      res.status(201).json(newUser);
    } catch (err) {
      console.error('Create user error:', err);
      res.status(500).json({ error: 'Failed to create user.' });
    }
  });

  // 5. DELETE /api/users/:id
  router.delete('/users/:id', async (req, res) => {
    try {
      const userId = req.params.id.trim().toLowerCase();
      const user = await User.findByIdAndDelete(userId);

      if (!user) {
        return res.status(404).json({ error: 'User not found.' });
      }

      // Broadcast user deleted event
      io.emit('user:deleted', { id: userId });

      // Disconnect socket for this user room if active
      io.to(userId).disconnectSockets();

      res.status(200).json({ message: 'User deleted successfully.' });
    } catch (err) {
      console.error('Delete user error:', err);
      res.status(500).json({ error: 'Failed to delete user.' });
    }
  });

  // 6. GET /api/chat/messages
  router.get('/chat/messages', async (req, res) => {
    try {
      const { myId, otherId } = req.query;
      if (!myId || !otherId) {
        return res.status(400).json({ error: 'Both myId and otherId queries are required.' });
      }

      const cleanMyId = myId.trim().toLowerCase();
      const cleanOtherId = otherId.trim().toLowerCase();

      // Fetch outbound and inbound messages
      const messages = await Message.find({
        $or: [
          { senderId: cleanMyId, receiverId: cleanOtherId },
          { senderId: cleanOtherId, receiverId: cleanMyId }
        ]
      }).sort({ createdAt: 1 });

      res.status(200).json(messages);
    } catch (err) {
      console.error('Get messages error:', err);
      res.status(500).json({ error: 'Failed to fetch messages.' });
    }
  });

  // 7. POST /api/chat/upload
  router.post('/chat/upload', upload.single('file'), (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No audio file uploaded.' });
      }

      // Generate server URL
      const serverUrl = process.env.SERVER_URL || `${req.protocol}://${req.get('host')}`;
      const audioUrl = `${serverUrl}/uploads/${req.file.filename}`;

      res.status(200).json({ audioUrl });
    } catch (err) {
      console.error('File upload error:', err);
      res.status(500).json({ error: 'Failed to upload file.' });
    }
  });

  // 8. POST /api/chat/message
  router.post('/chat/message', async (req, res) => {
    try {
      const { id, senderId, senderName, receiverId, receiverName, audioUrl, duration } = req.body;
      
      if (!id || !senderId || !receiverId || !audioUrl || duration === undefined) {
        return res.status(400).json({ error: 'Missing message fields.' });
      }

      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + 5 * 60 * 1000); // 5 minutes expiration

      const newMessage = new Message({
        _id: id,
        senderId: senderId.trim().toLowerCase(),
        senderName,
        receiverId: receiverId.trim().toLowerCase(),
        receiverName,
        audioUrl,
        duration,
        createdAt,
        expiresAt,
        listened: false,
      });

      await newMessage.save();

      // Broadcast new message socket event to sender's room and receiver's room
      io.to(newMessage.senderId).emit('message:new', newMessage);
      io.to(newMessage.receiverId).emit('message:new', newMessage);

      res.status(201).json(newMessage);
    } catch (err) {
      console.error('Save message error:', err);
      res.status(500).json({ error: 'Failed to save message.' });
    }
  });

  // 9. PUT /api/chat/messages/:id/listened (Self-destruct message)
  router.put('/chat/messages/:id/listened', async (req, res) => {
    try {
      const messageId = req.params.id;
      const message = await Message.findById(messageId);

      if (!message) {
        return res.status(404).json({ error: 'Message not found.' });
      }

      console.log(`Message "${messageId}" marked as listened. Immediate self-destructing...`);

      // 1. Delete the physical audio file
      deleteAudioFile(message.audioUrl);

      // 2. Delete document from DB
      await Message.findByIdAndDelete(messageId);

      // 3. Broadcast message deletion to both sender and receiver
      io.to(message.senderId).emit('message:deleted', { id: messageId });
      io.to(message.receiverId).emit('message:deleted', { id: messageId });

      res.status(200).json({ success: true, message: 'Message self-destructed.' });
    } catch (err) {
      console.error('Self-destruct message error:', err);
      res.status(500).json({ error: 'Failed to process self-destruct.' });
    }
  });

  return { router, deleteAudioFile };
};
