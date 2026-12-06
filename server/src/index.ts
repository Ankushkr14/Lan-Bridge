import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { networkInterfaces } from "node:os";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { SignalMessage } from "@lan-bridge/shared";
import { LobbyManager } from "./LobbyManager.js";
import { Heartbeat } from "./Heartbeat.js";
import { registerUniqueVisitor } from "./VisitorCounter.js";

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";
const localVisitorOrigins = "http://localhost:5173,http://127.0.0.1:5173";
const visitorCounterOrigins = new Set(
  (process.env.VISITOR_COUNTER_ORIGINS ??
    (process.env.NODE_ENV === "production" ? "" : localVisitorOrigins))
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);

const httpServer = createServer((request, response) => {
  void handleHttpRequest(request, response).catch((error: unknown) => {
    console.error(
      "HTTP request failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});

async function handleHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
    return;
  }

  if (request.url === "/api/visitors") {
    await handleVisitorCounter(request, response);
    return;
  }

  response.writeHead(404);
  response.end();
}

async function handleVisitorCounter(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const origin = request.headers.origin;
  if (!origin || !visitorCounterOrigins.has(origin)) {
    response.writeHead(403, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Origin is not allowed." }));
    return;
  }

  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  response.setHeader("Access-Control-Max-Age", "600");
  response.setHeader("Vary", "Origin");
  response.setHeader("Cache-Control", "no-store");

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST, OPTIONS" });
    response.end();
    return;
  }
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    response.writeHead(415, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Expected a JSON request." }));
    return;
  }

  let rawBody = "";
  for await (const chunk of request) {
    rawBody += chunk.toString();
    if (rawBody.length > 1024) {
      request.resume();
      response.writeHead(413, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Request body is too large." }));
      return;
    }
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Invalid JSON request." }));
    return;
  }

  const visitorId = body && typeof body === "object" && "visitorId" in body
    ? body.visitorId
    : undefined;
  if (
    typeof visitorId !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(visitorId)
  ) {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Invalid visitor identifier." }));
    return;
  }

  try {
    const uniqueVisitors = await registerUniqueVisitor(visitorId);
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ uniqueVisitors }));
  } catch (error) {
    const notConfigured = error instanceof Error &&
      error.message === "Visitor counter storage is not configured.";
    console.error(
      "Visitor counter unavailable:",
      error instanceof Error ? error.message : "unknown error",
    );
    response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({
      error: notConfigured ? "not_configured" : "Visitor counter is temporarily unavailable.",
    }));
  }
}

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