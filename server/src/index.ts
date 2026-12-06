import { createServer, type IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { SignalMessage } from "@lan-bridge/shared";
import { LobbyManager } from "./LobbyManager.js";
import { Heartbeat } from "./Heartbeat.js";

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";

const httpServer = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
    return;
  }
  response.writeHead(404);
  response.end();
});

const send = (socket: WebSocket, message: SignalMessage): void => {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
};

const lobby = new LobbyManager(send);
const heartbeat = new Heartbeat(lobby);
const webSocketServer = new WebSocketServer({ server: httpServer });

function clientAddress(request: IncomingMessage): string | null {
  const forwarded = request.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (value) return value.split(",")[0].trim();
  return request.socket.remoteAddress ?? null;
}

function ipv4Number(address: string): number | null {
  const octets = address.split(".");
  if (octets.length !== 4) return null;
  const values = octets.map(Number);
  if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return null;
  }
  return values.reduce((result, value) => (result * 256 + value) >>> 0, 0);
}

function normalizedAddress(address: string): string {
  return address.replace(/^::ffff:/i, "");
}

function lobbyNetworkIdentity(request: IncomingMessage): string | null {
  const address = clientAddress(request);
  if (!address) return null;

  const normalized = normalizedAddress(address);
  const clientIp = ipv4Number(normalized);
  if (clientIp === null || request.headers["x-forwarded-for"]) return normalized;

  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const localIp = ipv4Number(entry.address);
      const mask = ipv4Number(entry.netmask);
      if (localIp === null || mask === null) continue;
      if (((clientIp & mask) >>> 0) === ((localIp & mask) >>> 0)) {
        return `ipv4:${(clientIp & mask) >>> 0}/${mask}`;
      }
    }
  }

  return normalized;
}

function localSourceAddress(request: IncomingMessage): string | null {
  if (request.headers["x-forwarded-for"]) return null;
  const address = normalizedAddress(clientAddress(request) ?? "");
  const clientIp = ipv4Number(address);
  if (clientIp === null) return null;

  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const localIp = ipv4Number(entry.address);
      const mask = ipv4Number(entry.netmask);
      if (localIp === null || mask === null) continue;
      if (((clientIp & mask) >>> 0) === ((localIp & mask) >>> 0)) {
        return address;
      }
    }
  }

  return null;
}

function isHostDevice(request: IncomingMessage): boolean {
  if (request.headers["x-forwarded-for"]) return false;
  const address = normalizedAddress(clientAddress(request) ?? "");
  if (address === "::1" || address === "127.0.0.1") return true;

  const clientIp = ipv4Number(address);
  if (clientIp === null) return false;
  return Object.values(networkInterfaces()).some((entries) =>
    (entries ?? []).some((entry) =>
      entry.family === "IPv4" &&
      !entry.internal &&
      ipv4Number(entry.address) === clientIp));
}

webSocketServer.on("connection", (socket, request) => {
  const peer = lobby.addPeer(socket);
  socket.on("pong", () => heartbeat.markAlive(socket));

  socket.on("message", (raw: RawData) => {
    let message: SignalMessage;
    try {
      message = JSON.parse(raw.toString()) as SignalMessage;
    } catch {
      return;
    }

    switch (message.type) {
      case "KEEPALIVE":
        break;
      case "HELLO":
        lobby.hello(
          peer,
          message.deviceId,
          message.deviceName,
          lobbyNetworkIdentity(request),
          localSourceAddress(request),
          isHostDevice(request),
        );
        break;
      case "CREATE_ROOM":
        lobby.createRoom(peer);
        break;
      case "JOIN_ROOM": {
        const joinResult = lobby.joinRoomByCode(peer, message.roomCode);
        if (joinResult === "invalid") {
          send(socket, {
            type: "ROOM_ERROR",
            message: "That room code is invalid or has expired.",
          });
        } else if (joinResult === "same-device") {
          send(socket, {
            type: "ROOM_ERROR",
            message: "This device is already in this room.",
          });
        } else {
          send(socket, { type: "ROOM_JOINED", roomCode: message.roomCode });
        }
        break;
      }
      case "SDP_OFFER":
      case "SDP_ANSWER":
      case "ICE_CANDIDATE":
        lobby.relay(peer.peerId, message);
        break;
    }
  });

  socket.on("close", () => lobby.removePeer(peer.peerId));
  socket.on("error", () => lobby.removePeer(peer.peerId));
});

heartbeat.start();

httpServer.listen(port, host, () => {
  console.log(`LAN Bridge signaling server listening on ws://${host}:${port}`);
});