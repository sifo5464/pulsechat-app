const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });

app.use(express.static(__dirname));

const servers = {
  main: {
    id: "main",
    name: "سيرفر سيفو",
    rooms: [
      { name: "عام", password: "" },
      { name: "ألعاب", password: "" },
      { name: "مشاريع", password: "" }
    ]
  },
  gaming: {
    id: "gaming",
    name: "الألعاب والبطولات",
    rooms: [
      { name: "دردشة-اللعب", password: "" },
      { name: "تشكيلات", password: "" },
      { name: "VIP", password: "123" }
    ]
  }
};

const pinnedMessages = new Map();
const onlineUsers = new Map(); // socket.id -> user info

function roomKey(serverId, room) {
  return `${serverId}::${room}`;
}

function dmKey(id1, id2) {
  return [id1, id2].sort().join("__dm__");
}

function sanitizeServersForClient() {
  return Object.values(servers).map((srv) => ({
    id: srv.id,
    name: srv.name,
    rooms: srv.rooms.map((r) => ({
      name: r.name,
      locked: Boolean(r.password)
    }))
  }));
}

function broadcastUsers() {
  const list = Array.from(onlineUsers.entries()).map(([id, info]) => ({
    id,
    username: info.username,
    serverId: info.serverId,
    room: info.room,
    avatar: info.avatar || "",
    status: info.status || "متاح"
  }));
  io.emit("users-update", list);
}

function getActiveChannel(info) {
  if (!info) return null;
  return info.dmWithId
    ? dmKey(info.socketId, info.dmWithId)
    : roomKey(info.serverId, info.room);
}

io.on("connection", (socket) => {
  socket.emit("servers-update", sanitizeServersForClient());

  socket.on("create-server", (rawName) => {
    const cleanName = (rawName || "").trim();
    if (!cleanName) return;

    const id = "srv_" + Date.now().toString(36);
    servers[id] = {
      id,
      name: cleanName,
      rooms: [
        { name: "عام", password: "" },
        { name: "صوت-ودردشة", password: "" }
      ]
    };

    io.emit("servers-update", sanitizeServersForClient());
    socket.emit("server-created", {
      id: servers[id].id,
      name: servers[id].name,
      rooms: servers[id].rooms.map((r) => ({ name: r.name, locked: false }))
    });
  });

  socket.on("create-room", ({ serverId, roomName, password }) => {
    const srv = servers[serverId];
    const cleanRoom = (roomName || "").trim().replace(/\s+/g, "-");
    if (!srv || !cleanRoom) return;

    if (srv.rooms.some((r) => r.name === cleanRoom)) {
      socket.emit("room-error", "توجد غرفة بهذا الاسم بالفعل في هذا السيرفر.");
      return;
    }

    srv.rooms.push({
      name: cleanRoom,
      password: (password || "").trim()
    });

    io.emit("servers-update", sanitizeServersForClient());
    socket.emit("room-created", { serverId, roomName: cleanRoom });
  });

  socket.on("rename-room", ({ serverId, oldName, newName }) => {
    const srv = servers[serverId];
    const cleanNew = (newName || "").trim().replace(/\s+/g, "-");
    if (!srv || !cleanNew || oldName === "عام") return;

    const roomObj = srv.rooms.find((r) => r.name === oldName);
    if (!roomObj) return;
    if (srv.rooms.some((r) => r.name === cleanNew)) {
      socket.emit("room-error", "هذا الاسم مستخدم بالفعل لغرفة أخرى.");
      return;
    }

    roomObj.name = cleanNew;
    const oldKey = roomKey(serverId, oldName);
    const newKey = roomKey(serverId, cleanNew);
    if (pinnedMessages.has(oldKey)) {
      pinnedMessages.set(newKey, pinnedMessages.get(oldKey));
      pinnedMessages.delete(oldKey);
    }

    for (const [uid, u] of onlineUsers.entries()) {
      if (u.serverId === serverId && u.room === oldName && !u.dmWithId) {
        u.room = cleanNew;
        onlineUsers.set(uid, u);
        io.sockets.sockets.get(uid)?.leave(oldKey);
        io.sockets.sockets.get(uid)?.join(newKey);
        io.to(uid).emit("active-location", {
          mode: "room",
          server: {
            id: srv.id,
            name: srv.name,
            rooms: srv.rooms.map((r) => ({ name: r.name, locked: Boolean(r.password) }))
          },
          room: cleanNew,
          pinned: pinnedMessages.get(newKey) || null
        });
      }
    }

    io.emit("servers-update", sanitizeServersForClient());
    broadcastUsers();
  });

  socket.on("delete-room", ({ serverId, roomName }) => {
    const srv = servers[serverId];
    if (!srv || roomName === "عام" || srv.rooms.length <= 1) return;

    srv.rooms = srv.rooms.filter((r) => r.name !== roomName);
    const fallbackRoom = srv.rooms[0]?.name || "عام";
    const oldKey = roomKey(serverId, roomName);
    const fallbackKey = roomKey(serverId, fallbackRoom);
    pinnedMessages.delete(oldKey);

    for (const [uid, u] of onlineUsers.entries()) {
      if (u.serverId === serverId && u.room === roomName && !u.dmWithId) {
        u.room = fallbackRoom;
        onlineUsers.set(uid, u);
        io.sockets.sockets.get(uid)?.leave(oldKey);
        io.sockets.sockets.get(uid)?.join(fallbackKey);
        io.to(uid).emit("active-location", {
          mode: "room",
          server: {
            id: srv.id,
            name: srv.name,
            rooms: srv.rooms.map((r) => ({ name: r.name, locked: Boolean(r.password) }))
          },
          room: fallbackRoom,
          pinned: pinnedMessages.get(fallbackKey) || null
        });
      }
    }

    io.emit("servers-update", sanitizeServersForClient());
    broadcastUsers();
  });

  socket.on("join-location", ({ username, serverId, room, avatar, status, password, bypassPassword }) => {
    const targetServer = servers[serverId] ? serverId : "main";
    const srvObj = servers[targetServer];
    const roomObj = srvObj.rooms.find((r) => r.name === room) || srvObj.rooms[0];
    const targetRoom = roomObj.name;

    if (roomObj.password && !bypassPassword && roomObj.password !== (password || "")) {
      socket.emit("room-password-required", {
        serverId: targetServer,
        room: targetRoom
      });
      return;
    }

    const cleanName = (username || "مستخدم").trim();
    const prev = onlineUsers.get(socket.id);

    if (prev) {
      if (prev.dmWithId) {
        socket.leave(dmKey(socket.id, prev.dmWithId));
      } else if (prev.serverId && prev.room) {
        socket.leave(roomKey(prev.serverId, prev.room));
        if (prev.serverId !== targetServer || prev.room !== targetRoom) {
          io.to(roomKey(prev.serverId, prev.room)).emit(
            "system-message",
            `${prev.username} غادر #${prev.room}`
          );
        }
      }
    }

    const currentAvatar = avatar !== undefined ? avatar : (prev && prev.avatar) || "";
    const currentStatus = status !== undefined ? status : (prev && prev.status) || "🟢 متاح";
    const rKey = roomKey(targetServer, targetRoom);

    socket.join(rKey);
    onlineUsers.set(socket.id, {
      socketId: socket.id,
      username: cleanName,
      serverId: targetServer,
      room: targetRoom,
      avatar: currentAvatar,
      status: currentStatus,
      dmWithId: null
    });

    io.to(rKey).emit(
      "system-message",
      `${cleanName} انضم إلى #${targetRoom} في (${srvObj.name})`
    );

    socket.emit("active-location", {
      mode: "room",
      server: {
        id: srvObj.id,
        name: srvObj.name,
        rooms: srvObj.rooms.map((r) => ({ name: r.name, locked: Boolean(r.password) }))
      },
      room: targetRoom,
      pinned: pinnedMessages.get(rKey) || null
    });

    broadcastUsers();
  });

  socket.on("open-dm", ({ targetId }) => {
    const me = onlineUsers.get(socket.id);
    const target = onlineUsers.get(targetId);
    if (!me || !target) return;

    if (me.dmWithId) {
      socket.leave(dmKey(socket.id, me.dmWithId));
    } else if (me.serverId && me.room) {
      socket.leave(roomKey(me.serverId, me.room));
    }

    const channel = dmKey(socket.id, targetId);
    socket.join(channel);
    me.dmWithId = targetId;
    onlineUsers.set(socket.id, me);

    socket.emit("dm-opened", {
      targetId,
      targetName: target.username,
      targetAvatar: target.avatar || "",
      targetStatus: target.status || "متاح",
      pinned: pinnedMessages.get(channel) || null
    });
  });

  socket.on("update-profile", ({ avatar, status }) => {
    const info = onlineUsers.get(socket.id);
    if (!info) return;
    if (typeof avatar === "string") info.avatar = avatar;
    if (typeof status === "string" && status.trim()) info.status = status.trim();
    onlineUsers.set(socket.id, info);
    broadcastUsers();
  });

  socket.on("typing", (isTyping) => {
    const info = onlineUsers.get(socket.id);
    if (!info) return;
    const channel = getActiveChannel(info);
    if (!channel) return;
    socket.to(channel).emit("user-typing", {
      userId: socket.id,
      username: info.username,
      isTyping: Boolean(isTyping)
    });
  });

  socket.on("chat-message", ({ text, image, replyTo, poll, gameSession }) => {
    const info = onlineUsers.get(socket.id);
    if (!info) return;
    const cleanText = (text || "").trim();
    if (!cleanText && !image && !poll && !gameSession) return;

    const channel = getActiveChannel(info);
    const msgId = "m_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    const payload = {
      msgId,
      channel,
      senderId: socket.id,
      user: info.username,
      avatar: info.avatar || "",
      text: cleanText,
      image: image || "",
      replyTo: replyTo || null,
      poll: poll ? { ...poll, votes: {} } : null,
      gameSession: gameSession ? { ...gameSession, closed: false } : null,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    };

    io.to(channel).emit("chat-message", payload);

    // تنبيه المنشن (@الاسم) حتى لو كان الشخص في غرفة أخرى
    if (cleanText) {
      for (const [uid, u] of onlineUsers.entries()) {
        if (uid !== socket.id && cleanText.includes(`@${u.username}`)) {
          io.to(uid).emit("mention-alert", {
            fromName: info.username,
            locationText: info.dmWithId ? "محادثة خاصة" : `${servers[info.serverId]?.name || ""} / #${info.room}`,
            text: cleanText
          });
        }
      }
    }

    if (info.dmWithId) {
      const targetUser = onlineUsers.get(info.dmWithId);
      if (targetUser && targetUser.dmWithId !== socket.id) {
        io.to(info.dmWithId).emit("dm-notification", {
          fromId: socket.id,
          fromName: info.username,
          preview: cleanText || (gameSession ? `🎮 جلسة: ${gameSession.game}` : poll ? "📊 استطلاع" : "📷 صورة")
        });
      }
    }
  });

  socket.on("edit-message", ({ msgId, newText }) => {
    const info = onlineUsers.get(socket.id);
    const clean = (newText || "").trim();
    if (!info || !msgId || !clean) return;
    const channel = getActiveChannel(info);
    io.to(channel).emit("message-edited", { msgId, newText: clean });
  });

  socket.on("delete-message", ({ msgId }) => {
    const info = onlineUsers.get(socket.id);
    if (!info || !msgId) return;
    const channel = getActiveChannel(info);
    io.to(channel).emit("message-deleted", { msgId });
  });

  socket.on("vote-poll", ({ msgId, optionIndex }) => {
    const info = onlineUsers.get(socket.id);
    if (!info || !msgId) return;
    const channel = getActiveChannel(info);
    io.to(channel).emit("poll-voted", {
      msgId,
      voterId: socket.id,
      voterName: info.username,
      optionIndex
    });
  });

  socket.on("toggle-session-status", ({ msgId }) => {
    const info = onlineUsers.get(socket.id);
    if (!info || !msgId) return;
    const channel = getActiveChannel(info);
    io.to(channel).emit("session-status-toggled", { msgId });
  });

  socket.on("react-message", ({ msgId, emoji }) => {
    const info = onlineUsers.get(socket.id);
    if (!info || !msgId || !emoji) return;
    const channel = getActiveChannel(info);
    io.to(channel).emit("message-reaction", {
      msgId,
      emoji,
      user: info.username
    });
  });

  socket.on("pin-message", ({ user, text }) => {
    const info = onlineUsers.get(socket.id);
    if (!info) return;
    const channel = getActiveChannel(info);
    const pinnedData = { user, text: text || "📷 صورة مرفقة" };
    pinnedMessages.set(channel, pinnedData);
    io.to(channel).emit("pinned-updated", pinnedData);
  });

  socket.on("unpin-message", () => {
    const info = onlineUsers.get(socket.id);
    if (!info) return;
    const channel = getActiveChannel(info);
    pinnedMessages.delete(channel);
    io.to(channel).emit("pinned-updated", null);
  });

  socket.on("send-invite", ({ targetId, serverId, room }) => {
    const sender = onlineUsers.get(socket.id);
    if (!sender || !targetId) return;
    const srv = servers[serverId] || servers[sender.serverId] || servers.main;
    io.to(targetId).emit("receive-invite", {
      fromId: socket.id,
      fromName: sender.username,
      serverId: srv.id,
      serverName: srv.name,
      room: room || sender.room || srv.rooms[0].name
    });
  });

  socket.on("invite-response", ({ fromId, accepted, serverId, room }) => {
    const responder = onlineUsers.get(socket.id);
    if (!responder) return;
    if (accepted) {
      io.to(fromId).emit("invite-accepted", {
        byName: responder.username,
        room
      });
    } else {
      io.to(fromId).emit("system-message", `${responder.username} رفض الدعوة إلى #${room}`);
    }
  });

  socket.on("disconnect", () => {
    const info = onlineUsers.get(socket.id);
    if (info) {
      onlineUsers.delete(socket.id);
      if (!info.dmWithId && info.serverId && info.room) {
        io.to(roomKey(info.serverId, info.room)).emit(
          "system-message",
          `${info.username} غادر #${info.room}`
        );
      }
      broadcastUsers();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});