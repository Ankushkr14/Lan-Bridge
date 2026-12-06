import type { SignalMessage } from '@lan-bridge/shared'

type PeerSignal = Extract<
  SignalMessage,
  { type: 'SDP_OFFER' | 'SDP_ANSWER' | 'ICE_CANDIDATE' }
>

export type PeerConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'failed'

interface PeerSession {
  connection: RTCPeerConnection
  dataChannel: RTCDataChannel | null
  screenSenders: RTCRtpSender[]
  remoteStream: MediaStream | null
  polite: boolean
  makingOffer: boolean
  ignoreOffer: boolean
  settingRemoteAnswerPending: boolean
  pendingCandidates: RTCIceCandidateInit[]
}

export class PeerConnectionManager {
  private readonly sessions = new Map<string, PeerSession>()
  private readonly reconnectTimers = new Map<string, number>()
  private readonly localPeerId: string
  private readonly sendSignal: (message: PeerSignal) => void
  private readonly onStatus: (peerId: string, status: PeerConnectionStatus) => void
  private readonly onRoute: (peerId: string, route: string) => void
  private readonly onDataChannel: (peerId: string, channel: RTCDataChannel) => void
  private readonly onRemoteStream: (peerId: string, stream: MediaStream | null) => void

  constructor(
    localPeerId: string,
    sendSignal: (message: PeerSignal) => void,
    onStatus: (peerId: string, status: PeerConnectionStatus) => void,
    onRoute: (peerId: string, route: string) => void,
    onDataChannel: (peerId: string, channel: RTCDataChannel) => void,
    onRemoteStream: (peerId: string, stream: MediaStream | null) => void,
  ) {
    this.localPeerId = localPeerId
    this.sendSignal = sendSignal
    this.onStatus = onStatus
    this.onRoute = onRoute
    this.onDataChannel = onDataChannel
    this.onRemoteStream = onRemoteStream
  }

  async connect(peerId: string): Promise<void> {
    this.clearReconnectTimer(peerId)
    const existing = this.sessions.get(peerId)
    if (
      existing &&
      existing.connection.connectionState !== 'failed' &&
      existing.connection.connectionState !== 'disconnected' &&
      existing.connection.connectionState !== 'closed' &&
      existing.dataChannel?.readyState !== 'closed'
    ) return
    if (existing) {
      for (const sender of existing.screenSenders) sender.track?.stop()
      existing.connection.close()
    }
    this.sessions.delete(peerId)

    const session = this.getOrCreateSession(peerId)
    if (session.connection.signalingState !== 'stable') return

    try {
      const channel = session.connection.createDataChannel('file-transfer', { ordered: true })
      this.watchDataChannel(channel, peerId, session)
      session.makingOffer = true
      await session.connection.setLocalDescription()
      if (session.connection.localDescription) {
        this.sendSignal({
          type: 'SDP_OFFER',
          targetPeerId: peerId,
          sdp: session.connection.localDescription,
        })
      }
    } finally {
      session.makingOffer = false
    }
  }

  async handleSignal(message: PeerSignal): Promise<void> {
    if (!message.fromPeerId) {
      throw new Error('Received a WebRTC signal without a sender peer ID')
    }
    const remotePeerId = message.fromPeerId
    const session = this.getOrCreateSession(remotePeerId)
    const connection = session.connection

    if (message.type === 'ICE_CANDIDATE') {
      await this.addIceCandidate(session, message.candidate)
      return
    }

    const description = message.sdp
    if (
      description.type === 'answer' &&
      connection.signalingState !== 'have-local-offer'
    ) return
    const readyForOffer =
      !session.makingOffer &&
      (connection.signalingState === 'stable' || session.settingRemoteAnswerPending)
    const offerCollision = description.type === 'offer' && !readyForOffer
    session.ignoreOffer = !session.polite && offerCollision
    if (session.ignoreOffer) return

    try {
      if (offerCollision && session.polite) {
        await connection.setLocalDescription({ type: 'rollback' })
      }

      session.settingRemoteAnswerPending = description.type === 'answer'
      await connection.setRemoteDescription(description)
      session.settingRemoteAnswerPending = false
      await this.flushCandidates(session)

      if (description.type === 'offer') {
        await connection.setLocalDescription()
        if (connection.localDescription) {
          this.sendSignal({
            type: 'SDP_ANSWER',
            targetPeerId: remotePeerId,
            sdp: connection.localDescription,
          })
        }
      }
    } catch (error) {
      session.settingRemoteAnswerPending = false
      throw error
    }
  }

  async startScreenShare(peerId: string, stream: MediaStream): Promise<void> {
    const session = this.sessions.get(peerId)
    if (!session || session.connection.connectionState !== 'connected') {
      throw new Error('Connect to the device before starting screen sharing.')
    }

    for (const track of stream.getTracks()) {
      if (track.kind === 'video') track.contentHint = 'detail'
      session.screenSenders.push(session.connection.addTrack(track, stream))
    }
    await this.renegotiate(peerId, session)
  }

  async stopScreenShare(peerId: string): Promise<void> {
    const session = this.sessions.get(peerId)
    if (!session) return

    for (const sender of session.screenSenders.splice(0)) {
      session.connection.removeTrack(sender)
      sender.track?.stop()
    }
    if (session.connection.signalingState === 'stable') {
      await this.renegotiate(peerId, session)
    }
  }

  close(peerId: string): void {
    this.clearReconnectTimer(peerId)
    const session = this.sessions.get(peerId)
    if (!session) return
    for (const sender of session.screenSenders) sender.track?.stop()
    session.screenSenders = []
    session.connection.close()
    this.sessions.delete(peerId)
    this.onRemoteStream(peerId, null)
    this.onStatus(peerId, 'disconnected')
  }

  dispose(): void {
    for (const peerId of this.sessions.keys()) this.close(peerId)
  }

  private getOrCreateSession(peerId: string): PeerSession {
    const existing = this.sessions.get(peerId)
    if (existing && existing.connection.connectionState !== 'closed') return existing

    const connection = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      iceCandidatePoolSize: 4,
    })
    const session: PeerSession = {
      connection,
      dataChannel: null,
      screenSenders: [],
      remoteStream: null,
      polite: this.localPeerId < peerId,
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswerPending: false,
      pendingCandidates: [],
    }
    this.sessions.set(peerId, session)

    connection.addEventListener('icecandidate', (event) => {
      if (event.candidate) {
        this.sendSignal({
          type: 'ICE_CANDIDATE',
          targetPeerId: peerId,
          candidate: event.candidate.toJSON(),
        })
      }
    })

    connection.addEventListener('datachannel', (event) => {
      this.watchDataChannel(event.channel, peerId, session)
    })

    connection.addEventListener('track', (event) => {
      if (!session.remoteStream) session.remoteStream = new MediaStream()
      if (!session.remoteStream.getTracks().some((track) => track.id === event.track.id)) {
        session.remoteStream.addTrack(event.track)
      }
      this.onRemoteStream(peerId, session.remoteStream)
      event.track.addEventListener('ended', () => {
        const stream = session.remoteStream
        if (!stream) return
        stream.removeTrack(event.track)
        this.onRemoteStream(peerId, stream.getTracks().length ? stream : null)
      })
    })

    connection.addEventListener('connectionstatechange', () => {
      const state = connection.connectionState
      if (state === 'connected' && session.dataChannel?.readyState === 'open') {
        this.onStatus(peerId, 'connected')
      } else if (state === 'disconnected' || state === 'failed') {
        this.onStatus(peerId, state)
      }
      if (state === 'connected') {
        this.clearReconnectTimer(peerId)
        void this.inspectRoute(peerId, connection).catch((error: unknown) => {
          console.error('Could not inspect WebRTC route', error)
        })
      } else if (state === 'disconnected' || state === 'failed') {
        this.scheduleReconnect(peerId, state === 'failed' ? 1000 : 4000)
      }
    })

    this.onStatus(peerId, 'connecting')
    return session
  }

  private watchDataChannel(
    channel: RTCDataChannel,
    peerId: string,
    session: PeerSession,
  ): void {
    session.dataChannel = channel
    this.onDataChannel(peerId, channel)
    channel.binaryType = 'arraybuffer'
    channel.addEventListener('open', () => this.onStatus(peerId, 'connected'))
    channel.addEventListener('close', () => {
      if (session.dataChannel === channel) {
        this.onStatus(peerId, 'disconnected')
        if (session.connection.connectionState === 'connected') {
          this.scheduleReconnect(peerId, 1000)
        }
      }
      if (
        session.connection.connectionState === 'disconnected' ||
        session.connection.connectionState === 'failed'
      ) {
        this.scheduleReconnect(peerId, 1000)
      }
    })
  }

  private scheduleReconnect(peerId: string, delayMs: number): void {
    if (this.reconnectTimers.has(peerId)) return
    const timer = window.setTimeout(() => {
      this.reconnectTimers.delete(peerId)
      void this.connect(peerId).catch((error: unknown) => {
        this.onStatus(peerId, 'failed')
        console.error('Could not reconnect to peer', error)
      })
    }, delayMs)
    this.reconnectTimers.set(peerId, timer)
  }

  private clearReconnectTimer(peerId: string): void {
    const timer = this.reconnectTimers.get(peerId)
    if (timer === undefined) return
    window.clearTimeout(timer)
    this.reconnectTimers.delete(peerId)
  }

  private async addIceCandidate(
    session: PeerSession,
    candidate: RTCIceCandidateInit,
  ): Promise<void> {
    if (session.ignoreOffer) return
    if (!session.connection.remoteDescription) {
      session.pendingCandidates.push(candidate)
      return
    }
    await session.connection.addIceCandidate(candidate)
  }

  private async flushCandidates(session: PeerSession): Promise<void> {
    const candidates = session.pendingCandidates.splice(0)
    for (const candidate of candidates) {
      await session.connection.addIceCandidate(candidate)
    }
  }

  private async renegotiate(peerId: string, session: PeerSession): Promise<void> {
    if (session.connection.signalingState !== 'stable') {
      throw new Error('The peer connection is already negotiating. Try again shortly.')
    }

    session.makingOffer = true
    try {
      await session.connection.setLocalDescription()
      if (session.connection.localDescription) {
        this.sendSignal({
          type: 'SDP_OFFER',
          targetPeerId: peerId,
          sdp: session.connection.localDescription,
        })
      }
    } finally {
      session.makingOffer = false
    }
  }

  private async inspectRoute(peerId: string, connection: RTCPeerConnection): Promise<void> {
    const stats = await connection.getStats()
    let selectedPair: RTCIceCandidatePairStats | undefined
    stats.forEach((report) => {
      if (
        report.type === 'candidate-pair' &&
        report.state === 'succeeded' &&
        (report.nominated || report.selected)
      ) {
        selectedPair = report as RTCIceCandidatePairStats
      }
    })
    if (!selectedPair) {
      this.onRoute(peerId, 'Direct connection')
      return
    }

    const localCandidate = stats.get(selectedPair.localCandidateId) as
      | (RTCStats & { candidateType?: string })
      | undefined
    const route = localCandidate?.candidateType === 'host'
      ? 'Direct LAN'
      : localCandidate?.candidateType === 'relay'
        ? 'Relayed P2P'
        : localCandidate?.candidateType === 'srflx'
          ? 'Direct P2P'
          : 'Direct connection'
    this.onRoute(peerId, route)
  }
}
