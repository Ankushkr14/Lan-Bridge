import type { PeerSummary, SignalMessage } from '@lan-bridge/shared'

const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000

export type SignalingStatus = 'connecting' | 'connected' | 'disconnected'

export class SignalingClient {
  private socket: WebSocket | null = null
  private reconnectTimer: number | null = null
  private keepaliveTimer: number | null = null
  private shouldReconnect = true
  private readonly url: string
  private readonly deviceName: string
  private readonly deviceId: string
  private readonly onStatus: (status: SignalingStatus) => void
  private readonly onPeers: (peers: PeerSummary[]) => void
  private readonly onPeerId: (peerId: string) => void
  private readonly onRoomCode: (roomCode: string) => void
  private readonly onMessage: (message: SignalMessage) => void

  constructor(
    url: string,
    deviceName: string,
    deviceId: string,
    onStatus: (status: SignalingStatus) => void,
    onPeers: (peers: PeerSummary[]) => void,
    onPeerId: (peerId: string) => void,
    onRoomCode: (roomCode: string) => void,
    onMessage: (message: SignalMessage) => void,
  ) {
    this.url = url
    this.deviceName = deviceName
    this.deviceId = deviceId
    this.onStatus = onStatus
    this.onPeers = onPeers
    this.onPeerId = onPeerId
    this.onRoomCode = onRoomCode
    this.onMessage = onMessage
  }

  connect(): void {
    this.shouldReconnect = true
    this.openSocket()
  }

  disconnect(): void {
    this.shouldReconnect = false
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearKeepalive()
    this.socket?.close()
    this.socket = null
  }

  createRoom(): void {
    this.send({ type: 'CREATE_ROOM' })
  }

  joinRoom(roomCode: string): void {
    this.send({ type: 'JOIN_ROOM', roomCode })
  }

  sendSignal(
    message: Extract<SignalMessage, { type: 'SDP_OFFER' | 'SDP_ANSWER' | 'ICE_CANDIDATE' }>,
  ): void {
    this.send(message)
  }

  private openSocket(): void {
    if (!this.shouldReconnect) return

    this.onStatus('connecting')
    const socket = new WebSocket(this.url)
    this.socket = socket

    socket.addEventListener('open', () => {
      this.onStatus('connected')
      this.send({ type: 'HELLO', deviceId: this.deviceId, deviceName: this.deviceName })
      this.keepaliveTimer = window.setInterval(() => {
        if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'KEEPALIVE' }))
        }
      }, KEEPALIVE_INTERVAL_MS)
    })

    socket.addEventListener('message', (event) => {
      let message: SignalMessage
      try {
        message = JSON.parse(String(event.data)) as SignalMessage
      } catch {
        return
      }

      this.onMessage(message)

      switch (message.type) {
        case 'WELCOME':
          this.onPeerId(message.peerId)
          this.onPeers(message.lobbyPeers)
          break
        case 'LOBBY_UPDATE':
          this.onPeers(message.peers)
          break
        case 'ROOM_CREATED':
        case 'ROOM_JOINED':
          this.onRoomCode(message.roomCode)
          break
      }
    })

    socket.addEventListener('close', () => {
      if (this.socket === socket) {
        this.socket = null
        this.clearKeepalive()
      }
      this.onStatus('disconnected')
      if (this.shouldReconnect && this.reconnectTimer === null) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null
          this.openSocket()
        }, 1500)
      }
    })

    socket.addEventListener('error', () => socket.close())
  }

  private clearKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  private send(message: SignalMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message))
    }
  }
}
