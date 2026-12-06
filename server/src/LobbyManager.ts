import { createHash, randomInt } from "node:crypto";
import type { WebSocket } from "ws";
import type { PeerSummary, SignalMessage } from "@lan-bridge/shared";

export interface ConnectedPeer {
  peerId: string;
  socket: WebSocket;
  deviceId: string | null;
  localAddressHash: string | null;
  isHostDevice: boolean;
  deviceName: string;
  networkHash: string | null;
  roomCode: string | null;
  lastPing: number;
  isAlive: boolean;
}

interface PairingRoom {
  peerIds: Set<string>;
  expiresAt: number;
  timeout: NodeJS.Timeout;
}

export type RoomJoinResult = "joined" | "invalid" | "same-device";

export class LobbyManager {
  private readonly peers = new Map<string, ConnectedPeer>();
  private readonly rooms = new Map<string, PairingRoom>();
  private readonly serverSalt = randomInt(1, 0x7fffffff).toString();
  private readonly roomTtlMs = 10 * 60 * 1000;

  constructor(
    private readonly send: (socket: WebSocket, message: SignalMessage) => void,
  ) {}

  addPeer(socket: WebSocket): ConnectedPeer {
    const peerId = crypto.randomUUID();
    const peer: ConnectedPeer = {
      peerId,
      socket,
      deviceId: null,
      localAddressHash: null,
      isHostDevice: false,
      deviceName: "Unknown device",
      networkHash: null,
      roomCode: null,
      lastPing: Date.now(),
      isAlive: true,
    };
    this.peers.set(peerId, peer);
    return peer;
  }

  hello(
    peer: ConnectedPeer,
    deviceId: string,
    deviceName: string,
    networkIdentity: string | null,
    localAddressIdentity: string | null,
    isHostDevice: boolean,
  ): void {
    peer.deviceId = typeof deviceId === "string"
      ? deviceId.trim().slice(0, 100) || peer.peerId
      : peer.peerId;
    peer.isHostDevice = isHostDevice;
    peer.localAddressHash = localAddressIdentity
      ? this.hashNetwork(localAddressIdentity)
      : null;
    peer.deviceName = typeof deviceName === "string"
      ? deviceName.trim().slice(0, 80) || "Unknown device"
      : "Unknown device";
    peer.networkHash = networkIdentity ? this.hashNetwork(networkIdentity) : null;

    this.send(peer.socket, {
      type: "WELCOME",
      peerId: peer.peerId,
      lobbyPeers: this.getLobbyPeers(peer),
    });
    this.broadcastLobby(peer.networkHash);
  }

  removePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;

    if (peer.roomCode) this.leaveRoom(peer);
    this.peers.delete(peerId);
    this.broadcastLobby(peer.networkHash);
  }

  createRoom(peer: ConnectedPeer): void {
    if (peer.roomCode) this.leaveRoom(peer);

    let roomCode: string;
    do {
      roomCode = randomInt(0, 1_000_000).toString().padStart(6, "0");
    } while (this.rooms.has(roomCode));

    const room = {
      peerIds: new Set<string>(),
      expiresAt: Date.now() + this.roomTtlMs,
      timeout: setTimeout(() => this.expireRoom(roomCode), this.roomTtlMs),
    };
    room.timeout.unref();
    this.rooms.set(roomCode, room);
    this.joinRoom(peer, roomCode);
    this.send(peer.socket, { type: "ROOM_CREATED", roomCode });
  }

  joinRoomByCode(peer: ConnectedPeer, roomCode: string): RoomJoinResult {
    if (!/^\d{6}$/.test(roomCode)) return "invalid";
    const room = this.rooms.get(roomCode);
    if (!room || room.expiresAt <= Date.now()) {
      if (room) this.expireRoom(roomCode);
      return "invalid";
    }

    for (const peerId of room.peerIds) {
      if (peerId === peer.peerId) continue;
      const existing = this.peers.get(peerId);
      if (existing && this.isSameDevice(peer, existing)) return "same-device";
    }

    if (peer.roomCode) this.leaveRoom(peer);

    this.joinRoom(peer, roomCode);
    for (const peerId of room.peerIds) {
      if (peerId === peer.peerId) continue;
      const existing = this.peers.get(peerId);
      if (!existing) continue;
      this.send(existing.socket, { type: "PEER_JOINED_ROOM", peer: this.summary(peer) });
      this.send(peer.socket, { type: "PEER_JOINED_ROOM", peer: this.summary(existing) });
    }
    return "joined";
  }

  relay(fromPeerId: string, message: SignalMessage): void {
    if (
      message.type !== "SDP_OFFER" &&
      message.type !== "SDP_ANSWER" &&
      message.type !== "ICE_CANDIDATE"
    ) return;

    const target = this.peers.get(message.targetPeerId);
    if (!target) return;

    const allowed = this.sameRoom(fromPeerId, message.targetPeerId) ||
      this.sameLobby(fromPeerId, message.targetPeerId);
    if (!allowed) return;

    this.send(target.socket, { ...message, fromPeerId });
  }

  getPeer(peerId: string): ConnectedPeer | undefined {
    return this.peers.get(peerId);
  }

  getPeerIds(): IterableIterator<string> {
    return this.peers.keys();
  }

  hashNetwork(publicIp: string): string {
    const normalizedIp = publicIp
      .trim()
      .replace(/^::ffff:/i, "")
      .replace(/\s/g, "");
    return createHash("sha256").update(`${this.serverSalt}:${normalizedIp}`).digest("hex");
  }

  private joinRoom(peer: ConnectedPeer, roomCode: string): void {
    peer.roomCode = roomCode;
    this.rooms.get(roomCode)?.peerIds.add(peer.peerId);
  }

  private leaveRoom(peer: ConnectedPeer): void {
    if (!peer.roomCode) return;
    const room = this.rooms.get(peer.roomCode);
    room?.peerIds.delete(peer.peerId);

    if (room) {
      for (const peerId of room.peerIds) {
        const remaining = this.peers.get(peerId);
        if (remaining) {
          this.send(remaining.socket, { type: "PEER_LEFT", peerId: peer.peerId });
        }
      }
    }
    if (room?.peerIds.size === 0) {
      clearTimeout(room.timeout);
      this.rooms.delete(peer.roomCode);
    }
    peer.roomCode = null;
  }

  private expireRoom(roomCode: string): void {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    clearTimeout(room.timeout);
    this.rooms.delete(roomCode);
    for (const peerId of room.peerIds) {
      const peer = this.peers.get(peerId);
      if (!peer || peer.roomCode !== roomCode) continue;
      peer.roomCode = null;
      this.send(peer.socket, {
        type: "ROOM_EXPIRED",
        message: "This pairing room expired. Create a new room to pair again.",
      });
    }
  }

  private broadcastLobby(networkHash: string | null): void {
    if (!networkHash) return;
    for (const peer of this.peers.values()) {
      if (peer.networkHash !== networkHash) continue;
      this.send(peer.socket, {
        type: "LOBBY_UPDATE",
        peers: this.getLobbyPeers(peer),
      });
    }
  }

  private getLobbyPeers(peer: ConnectedPeer): PeerSummary[] {
    if (!peer.networkHash) return [];
    return Array.from(this.peers.values())
      .filter((candidate) =>
        candidate.peerId !== peer.peerId &&
        candidate.deviceId !== peer.deviceId &&
        !(candidate.localAddressHash &&
          candidate.localAddressHash === peer.localAddressHash) &&
        !(candidate.isHostDevice && peer.isHostDevice) &&
        candidate.networkHash === peer.networkHash)
      .map((candidate) => this.summary(candidate));
  }

  private summary(peer: ConnectedPeer): PeerSummary {
    return { peerId: peer.peerId, deviceName: peer.deviceName };
  }

  private sameLobby(fromPeerId: string, targetPeerId: string): boolean {
    const from = this.peers.get(fromPeerId);
    const target = this.peers.get(targetPeerId);
    return Boolean(from?.networkHash && from.networkHash === target?.networkHash);
  }

  private sameRoom(fromPeerId: string, targetPeerId: string): boolean {
    const from = this.peers.get(fromPeerId);
    const target = this.peers.get(targetPeerId);
    return Boolean(from?.roomCode && from.roomCode === target?.roomCode);
  }

  private isSameDevice(left: ConnectedPeer, right: ConnectedPeer): boolean {
    return Boolean(
      left.deviceId === right.deviceId ||
      (left.localAddressHash && left.localAddressHash === right.localAddressHash) ||
      (left.isHostDevice && right.isHostDevice),
    );
  }
}