import type { WebSocket } from "ws";
import type { LobbyManager } from "./LobbyManager.js";

export class Heartbeat {
  constructor(
    private readonly lobby: LobbyManager,
    private readonly intervalMs = 15_000,
  ) {}

  start(): void {
    setInterval(() => {
      for (const peerId of this.peerIds()) {
        const peer = this.lobby.getPeer(peerId);
        if (!peer) continue;
        if (!peer.isAlive) {
          peer.socket.terminate();
          this.lobby.removePeer(peer.peerId);
          continue;
        }
        peer.isAlive = false;
        peer.socket.ping();
      }
    }, this.intervalMs).unref();
  }

  private peerIds(): IterableIterator<string> {
    return this.lobby.getPeerIds();
  }

  markAlive(socket: WebSocket): void {
    for (const peerId of this.peerIds()) {
      const peer = this.lobby.getPeer(peerId);
      if (peer?.socket === socket) {
        peer.isAlive = true;
        peer.lastPing = Date.now();
        break;
      }
    }
  }
}