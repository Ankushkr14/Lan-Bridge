import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import type { PeerSummary, SignalMessage } from '@lan-bridge/shared'
import {
  FileTransferManager,
  MEMORY_DOWNLOAD_LIMIT,
  type TransferView,
} from './webrtc/FileTransferManager'
import { PeerConnectionManager, type PeerConnectionStatus } from './webrtc/PeerConnectionManager'
import { SignalingClient, type SignalingStatus } from './webrtc/SignalingClient'
import { createRandomId } from './utils/randomId'
import { Brand, BrandMark } from './Brand'
import HomePage from './HomePage'
import ThemeToggle, { type Theme } from './ThemeToggle'
import './App.css'

const DEVICE_ID_STORAGE_KEY = 'lan-bridge-device-id'
const ROOM_CODE_STORAGE_KEY = 'lan-bridge-room-code'
const VISITOR_ID_STORAGE_KEY = 'lan-bridge-visitor-id'
const HAS_VISITED_SITE_STORAGE_KEY = 'lan-bridge-has-visited'
const THEME_STORAGE_KEY = 'lan-bridge-theme'
const VISITOR_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
type VisitorCountStatus = 'loading' | 'ready' | 'setup' | 'unavailable'

interface VisitorCount {
  count: number | null
  status: VisitorCountStatus
}

function getSignalingUrl(): string {
  const configuredUrl = import.meta.env.VITE_SIGNALING_URL?.trim()
  if (configuredUrl) return configuredUrl

  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${protocol}://${window.location.hostname}:3001`
}

function getVisitorApiUrl(): string {
  const url = new URL(getSignalingUrl())
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = '/api/visitors'
  url.search = ''
  url.hash = ''
  return url.toString()
}

function getVisitorId(): string {
  const savedId = window.localStorage.getItem(VISITOR_ID_STORAGE_KEY)
  if (savedId && VISITOR_ID_PATTERN.test(savedId)) return savedId

  const visitorId = createRandomId()
  window.localStorage.setItem(VISITOR_ID_STORAGE_KEY, visitorId)
  return visitorId
}

function useVisitorCount(): VisitorCount {
  const [count, setCount] = useState<number | null>(null)
  const [status, setStatus] = useState<VisitorCountStatus>('loading')

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(getVisitorApiUrl(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ visitorId: getVisitorId() }),
          signal: controller.signal,
        })
        const result = await response.json() as {
          error?: unknown
          uniqueVisitors?: unknown
        }
        if (result.error === 'not_configured') {
          setStatus('setup')
          return
        }
        if (!response.ok) throw new Error('Visitor count request failed.')
        if (
          typeof result.uniqueVisitors !== 'number' ||
          !Number.isSafeInteger(result.uniqueVisitors) ||
          result.uniqueVisitors < 0
        ) {
          throw new Error('Visitor count returned an invalid total.')
        }
        setCount(result.uniqueVisitors)
        setStatus('ready')
      } catch {
        if (!controller.signal.aborted) setStatus('unavailable')
      }
    })()
    return () => controller.abort()
  }, [])

  return { count, status }
}

function isWorkspaceRoute(isInitialLoad = false): boolean {
  if (window.location.hash === '#home') return false
  if (
    window.location.hash === '#app' ||
    Boolean(new URLSearchParams(window.location.search).get('code'))
  ) {
    return true
  }

  const hasVisitedSite =
    window.localStorage.getItem(HAS_VISITED_SITE_STORAGE_KEY) === 'true' ||
    window.localStorage.getItem(DEVICE_ID_STORAGE_KEY) !== null ||
    window.localStorage.getItem(VISITOR_ID_STORAGE_KEY) !== null
  const historyRoute = window.history.state?.lanBridgeRoute
  if (historyRoute === 'home') return isInitialLoad && hasVisitedSite
  if (historyRoute === 'app') return true

  return hasVisitedSite
}

function getInitialTheme(): Theme {
  const savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
  if (savedTheme === 'light' || savedTheme === 'dark') return savedTheme
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function getConnectionLabel(status: SignalingStatus): string {
  if (status === 'connected') return 'Ready to connect'
  if (status === 'disconnected') return 'Reconnecting…'
  return import.meta.env.VITE_SIGNALING_URL?.trim() ? 'Waking server…' : 'Connecting…'
}

function getDeviceId(): string {
  const savedId = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY)
  if (savedId) return savedId

  const deviceId = createRandomId()
  window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, deviceId)
  return deviceId
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`
}

interface WorkspaceProps {
  visitorCount: number | null
  visitorCountStatus: VisitorCountStatus
  theme: Theme
  onToggleTheme: () => void
  onHome: () => void
}

function Workspace({
  visitorCount,
  visitorCountStatus,
  theme,
  onToggleTheme,
  onHome,
}: WorkspaceProps) {
  const [status, setStatus] = useState<SignalingStatus>('connecting')
  const [peers, setPeers] = useState<PeerSummary[]>([])
  const [peerStatuses, setPeerStatuses] = useState<Record<string, PeerConnectionStatus>>({})
  const [peerRoutes, setPeerRoutes] = useState<Record<string, string>>({})
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({})
  const [transfers, setTransfers] = useState<TransferView[]>([])
  const [roomCode, setRoomCode] = useState(
    () => window.localStorage.getItem(ROOM_CODE_STORAGE_KEY) ?? '',
  )
  const [joinCode, setJoinCode] = useState(
    () => new URLSearchParams(window.location.search).get('code')?.replace(/\D/g, '').slice(0, 6) ?? '',
  )
  const [showRoomQr, setShowRoomQr] = useState(false)
  const [activeView, setActiveView] = useState<'files' | 'tools'>('files')
  const [selectedPeerId, setSelectedPeerId] = useState('')
  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const [clipboardText, setClipboardText] = useState('')
  const [incomingClipboard, setIncomingClipboard] = useState<{ peerId: string; text: string } | null>(null)
  const [activeSharePeerId, setActiveSharePeerId] = useState('')
  const [notice, setNotice] = useState('')
  const roomPeersRef = useRef(new Map<string, PeerSummary>())
  const autoDownloadedTransfersRef = useRef(new Set<string>())
  const managerRef = useRef<PeerConnectionManager | null>(null)
  const transferManagerRef = useRef<FileTransferManager | null>(null)
  const localStreamsRef = useRef(new Map<string, MediaStream>())
  const stoppingSharesRef = useRef(new Set<string>())
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const noticeTimerRef = useRef<number | null>(null)

  if (!transferManagerRef.current) {
    transferManagerRef.current = new FileTransferManager(
      (transfer) => {
        setTransfers((current) => {
          const index = current.findIndex((item) => item.transferId === transfer.transferId)
          if (index < 0) return [transfer, ...current]
          const next = [...current]
          next[index] = transfer
          return next
        })
        if (transfer.direction === 'sending' && transfer.status === 'complete') {
          showNotice('Files sent successfully.')
        }
        if (
          transfer.direction === 'receiving' &&
          transfer.status === 'complete' &&
          transfer.downloads?.length &&
          !autoDownloadedTransfersRef.current.has(transfer.transferId)
        ) {
          autoDownloadedTransfersRef.current.add(transfer.transferId)
          let automaticDownloadError = ''
          for (const download of transfer.downloads) {
            const link = document.createElement('a')
            link.href = download.url
            link.download = download.name
            link.style.display = 'none'
            try {
              document.body.append(link)
              link.click()
            } catch (error) {
              automaticDownloadError = error instanceof Error ? error.message : 'browser error'
            } finally {
              link.remove()
            }
            transferManagerRef.current?.releaseDownload(download.url)
          }
          showNotice(automaticDownloadError
            ? `Automatic download failed: ${automaticDownloadError}. Use the button below.`
            : 'Transfer complete. If the download did not start, use the button below.')
        }
      },
      (transfer) => {
        const peer = peers.find((item) => item.peerId === transfer.peerId)
        showNotice(`${peer?.deviceName ?? 'A nearby device'} wants to send ${transfer.files.length} file${transfer.files.length === 1 ? '' : 's'}.`)
      },
      (remotePeerId, text) => setIncomingClipboard({ peerId: remotePeerId, text }),
      (message) => showNotice(message),
      getDeviceId(),
    )
  }

  const transferManager = transferManagerRef.current
  const deviceName = useMemo(() => {
    const platform = navigator.userAgent.includes('Android')
      ? 'Android'
      : navigator.userAgent.includes('iPhone')
        ? 'iPhone'
        : navigator.platform || 'Desktop'
    const browser = navigator.userAgent.includes('Chrome')
      ? 'Chrome'
      : navigator.userAgent.includes('Firefox')
        ? 'Firefox'
        : 'Browser'
    return `${platform} • ${browser}`
  }, [])
  const deviceId = useMemo(() => getDeviceId(), [])

  const client = useMemo(
    () => new SignalingClient(
      getSignalingUrl(),
      deviceName,
      deviceId,
      (nextStatus) => {
        setStatus(nextStatus)
      },
      (lobbyPeers) => {
        const peersById = new Map(lobbyPeers.map((peer) => [peer.peerId, peer]))
        for (const peer of roomPeersRef.current.values()) {
          peersById.set(peer.peerId, peer)
        }
        for (const peer of lobbyPeers) roomPeersRef.current.set(peer.peerId, peer)
        setPeers(Array.from(peersById.values()))
      },
      (id) => {
        managerRef.current?.dispose()
        roomPeersRef.current.clear()
        managerRef.current = new PeerConnectionManager(
          id,
          (message) => client.sendSignal(message),
          (remotePeerId, connectionStatus) => {
            setPeerStatuses((current) => ({ ...current, [remotePeerId]: connectionStatus }))
          },
          (remotePeerId, route) => {
            setPeerRoutes((current) => ({ ...current, [remotePeerId]: route }))
          },
          (remotePeerId, channel) => {
            const remoteDeviceId = roomPeersRef.current.get(remotePeerId)?.deviceId ?? null
            transferManager.attachChannel(remotePeerId, channel, remoteDeviceId)
          },
          (remotePeerId, stream) => {
            setRemoteStreams((current) => {
              const next = { ...current }
              if (stream) next[remotePeerId] = stream
              else delete next[remotePeerId]
              return next
            })
          },
        )
        const savedRoomCode = window.localStorage.getItem(ROOM_CODE_STORAGE_KEY)
        if (savedRoomCode) client.joinRoom(savedRoomCode)
      },
      (nextRoomCode) => {
        setRoomCode(nextRoomCode)
        try {
          window.localStorage.setItem(ROOM_CODE_STORAGE_KEY, nextRoomCode)
        } catch {
          showNotice('Could not save the room code for reconnecting after a reload.')
        }
      },
      (message: SignalMessage) => {
        if (message.type === 'PEER_JOINED_ROOM') {
          roomPeersRef.current.set(message.peer.peerId, message.peer)
          setPeers((current) => current.some((peer) => peer.peerId === message.peer.peerId)
            ? current
            : [...current, message.peer])
          connectToPeer(message.peer.peerId)
        } else if (message.type === 'PEER_LEFT') {
          roomPeersRef.current.delete(message.peerId)
          setPeers((current) => current.filter((peer) => peer.peerId !== message.peerId))
          managerRef.current?.close(message.peerId)
          setPeerStatuses((current) => {
            const next = { ...current }
            delete next[message.peerId]
            return next
          })
          setPeerRoutes((current) => {
            const next = { ...current }
            delete next[message.peerId]
            return next
          })
          setRemoteStreams((current) => {
            const next = { ...current }
            delete next[message.peerId]
            return next
          })
        } else if (message.type === 'ROOM_ERROR') {
          if (message.message.includes('invalid or has expired')) {
            window.localStorage.removeItem(ROOM_CODE_STORAGE_KEY)
            setRoomCode('')
          }
          showNotice(message.message)
        } else if (message.type === 'ROOM_JOINED') {
          setRoomCode(message.roomCode)
          setJoinCode('')
        } else if (message.type === 'ROOM_EXPIRED') {
          window.localStorage.removeItem(ROOM_CODE_STORAGE_KEY)
          setRoomCode('')
          showNotice(message.message)
        } else if (
          message.type === 'SDP_OFFER' ||
          message.type === 'SDP_ANSWER' ||
          message.type === 'ICE_CANDIDATE'
        ) {
          void managerRef.current?.handleSignal(message).catch((error: unknown) => {
            showNotice(error instanceof Error ? error.message : 'WebRTC negotiation failed.')
          })
        }
      },
    ),
    [deviceId, deviceName, transferManager],
  )

  useEffect(() => {
    void transferManager.initialize().catch((error: unknown) => {
      showNotice(error instanceof Error ? error.message : 'Could not restore paused transfers.')
    })
    client.connect()
    return () => {
      client.disconnect()
      managerRef.current?.dispose()
    }
  }, [client, transferManager])

  useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('code')) return
    url.searchParams.delete('code')
    window.history.replaceState(null, '', url)
  }, [])

  useEffect(() => {
    if (folderInputRef.current) folderInputRef.current.setAttribute('webkitdirectory', '')
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
      for (const stream of localStreamsRef.current.values()) {
        for (const track of stream.getTracks()) track.stop()
      }
    }
  }, [])

  function showNotice(message: string): void {
    setNotice(message)
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 5000)
  }

  function connectedPeers(): PeerSummary[] {
    return peers.filter((peer) => peerStatuses[peer.peerId] === 'connected')
  }

  function getSelectedPeerId(): string {
    const connected = connectedPeers()
    if (connected.some((peer) => peer.peerId === selectedPeerId)) return selectedPeerId
    return connected.length === 1 ? connected[0].peerId : ''
  }

  function activePeers(): PeerSummary[] {
    return peers.filter((peer) =>
      peerStatuses[peer.peerId] === 'connected' ||
      peerStatuses[peer.peerId] === 'connecting')
  }

  function connectToPeer(remotePeerId: string): void {
    void managerRef.current?.connect(remotePeerId).catch((error: unknown) => {
      showNotice(error instanceof Error ? error.message : 'Could not connect.')
      setPeerStatuses((current) => ({ ...current, [remotePeerId]: 'failed' }))
    })
  }

  function disconnectPeer(remotePeerId: string): void {
    managerRef.current?.close(remotePeerId)
    setPeerStatuses((current) => {
      const next = { ...current }
      delete next[remotePeerId]
      return next
    })
    setPeerRoutes((current) => {
      const next = { ...current }
      delete next[remotePeerId]
      return next
    })
    setRemoteStreams((current) => {
      const next = { ...current }
      delete next[remotePeerId]
      return next
    })
    setSelectedPeerId((current) => current === remotePeerId ? '' : current)
  }

  async function handleSendFiles(): Promise<void> {
    const targetPeerId = getSelectedPeerId()
    if (!targetPeerId || selectedFiles.length === 0) {
      showNotice('Choose files and a connected device first.')
      return
    }
    const targetPeer = peers.find((peer) => peer.peerId === targetPeerId)
    if (!targetPeer) {
      showNotice('The selected device is no longer connected.')
      return
    }
    try {
      await transferManager.offerFiles(targetPeerId, targetPeer.deviceId, selectedFiles)
      setSelectedFiles([])
      if (fileInputRef.current) fileInputRef.current.value = ''
      if (folderInputRef.current) folderInputRef.current.value = ''
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not start the transfer.')
    }
  }

  async function acceptTransfer(
    transfer: TransferView,
    mode: 'folder' | 'download',
  ): Promise<void> {
    try {
      await transferManager.accept(transfer.transferId, mode)
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not accept this transfer.')
    }
  }

  async function startScreenShare(remotePeerId: string): Promise<void> {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showNotice('Screen sharing is not supported in this browser.')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1920, max: 2560 },
          height: { ideal: 1080, max: 1440 },
          frameRate: { ideal: 30, max: 60 },
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      localStreamsRef.current.set(remotePeerId, stream)
      await managerRef.current?.startScreenShare(remotePeerId, stream)
      setActiveSharePeerId(remotePeerId)
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (!stoppingSharesRef.current.has(remotePeerId)) {
            void stopScreenShare(remotePeerId)
          }
        }, { once: true })
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Screen sharing was cancelled.')
    }
  }

  async function stopScreenShare(remotePeerId: string): Promise<void> {
    if (stoppingSharesRef.current.has(remotePeerId)) return
    stoppingSharesRef.current.add(remotePeerId)
    try {
      await managerRef.current?.stopScreenShare(remotePeerId)
      setActiveSharePeerId((current) => current === remotePeerId ? '' : current)
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not stop screen sharing.')
    } finally {
      localStreamsRef.current.delete(remotePeerId)
      stoppingSharesRef.current.delete(remotePeerId)
    }
  }

  async function readClipboard(): Promise<void> {
    try {
      setClipboardText(await navigator.clipboard.readText())
    } catch {
      showNotice('Clipboard access was denied. Paste the text into the box instead.')
    }
  }

  async function copyIncomingClipboard(): Promise<void> {
    if (!incomingClipboard) return
    try {
      await navigator.clipboard.writeText(incomingClipboard.text)
      setIncomingClipboard(null)
      showNotice('Copied to clipboard.')
    } catch {
      showNotice('Clipboard write was denied. Select and copy the text manually.')
    }
  }

  const pendingTransfers = transfers.filter((item) =>
    item.direction === 'receiving' && item.status === 'waiting')
  const visibleTransfers = transfers.filter((item) =>
    item.status === 'waiting' ||
    item.status === 'transferring' ||
    item.status === 'paused' ||
    item.status === 'complete')
  const selectablePeers = connectedPeers()
  const targetPeerId = getSelectedPeerId()
  const activeDevices = activePeers()

  return (
    <main className="app-shell workspace-shell">
      <header className="topbar">
        <Brand />
        <div className="topbar-right">
          <button className="workspace-home-button" type="button" onClick={onHome}>
            <svg aria-hidden="true" viewBox="0 0 20 20" fill="none">
              <path d="m3.5 9 6.5-5.5L16.5 9v7a1 1 0 0 1-1 1h-4v-5H8.5v5h-4a1 1 0 0 1-1-1V9Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Home
          </button>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <span className={`connection-pill connection-${status}`}>
            <span className="connection-dot" />
            {getConnectionLabel(status)}
          </span>
          <span className="device-label">{deviceName}</span>
        </div>
      </header>

      <section className="intro">
        <div>
          <p className="eyebrow">YOUR PRIVATE SHARING SPACE</p>
          <h1>Send files between devices.</h1>
          <p className="intro-copy">
            Create a room here, join it from your other device, then choose what to send.
          </p>
        </div>
      </section>

      <section className="pair-card panel">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CONNECTION</p>
            <h2>Connect your devices</h2>
          </div>
        </div>
        <div className="pair-options">
          <section className="pair-option">
            <div className="pair-option-heading">
              <strong>{roomCode ? 'Your room is ready' : 'Create a room'}</strong>
              <small>
                {roomCode
                  ? 'Share this code or scan the QR with your other device.'
                  : 'Generate a code to connect another device.'}
              </small>
            </div>
            {roomCode ? (
              <div className="room-code-content">
                <div className="room-display" role="group" aria-label="Your room code">
                  <span>Pairing code</span>
                  <strong>{roomCode}</strong>
                  <small>Expires in 10 minutes</small>
                </div>
                <div className="room-actions">
                  <button
                    className="button button-secondary"
                    type="button"
                    onClick={() => setShowRoomQr(true)}
                  >
                    Show QR
                  </button>
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => client.createRoom()}
                  >
                    Create new code
                  </button>
                </div>
              </div>
            ) : (
              <button className="button button-primary create-room-button" type="button" onClick={() => client.createRoom()}>
                Create room
              </button>
            )}
          </section>

          <form
            className="pair-option join-option"
            onSubmit={(event) => {
              event.preventDefault()
              client.joinRoom(joinCode)
            }}
          >
            <div className="pair-option-heading">
              <strong>Join with a code</strong>
              <small>Enter the 6-digit code shown on your other device.</small>
            </div>
            <div className="join-form-controls">
              <input
                value={joinCode}
                onChange={(event) => setJoinCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6-digit code"
                inputMode="numeric"
                aria-label="Room code"
                maxLength={6}
              />
              <button className="button button-secondary" type="submit" disabled={joinCode.length !== 6}>
                Join
              </button>
            </div>
          </form>
        </div>
      </section>

      <nav className="view-switch" aria-label="App sections">
        <button
          className={activeView === 'files' ? 'view-switch-active' : ''}
          type="button"
          aria-pressed={activeView === 'files'}
          onClick={() => setActiveView('files')}
        >
          Files
          {pendingTransfers.length > 0 && <span className="view-badge">{pendingTransfers.length}</span>}
        </button>
        <button
          className={activeView === 'tools' ? 'view-switch-active' : ''}
          type="button"
          aria-pressed={activeView === 'tools'}
          onClick={() => setActiveView('tools')}
        >
          More tools
        </button>
      </nav>

      {activeView === 'files' && (
        <>
          <div className={`content-grid ${activeDevices.length === 0 ? 'content-grid-single' : ''}`}>
            {activeDevices.length > 0 && (
              <section className="panel devices-panel">
                <div className="section-heading">
                  <div>
                    <p className="eyebrow">CONNECTED</p>
                    <h2>Devices <span className="count-badge">{activeDevices.length}</span></h2>
                  </div>
                </div>
                <div className="device-list">
                  {activeDevices.map((peer) => (
                    <article className="device-card" key={peer.peerId}>
                      <span className="device-avatar">{peer.deviceName.slice(0, 1).toUpperCase()}</span>
                      <div className="device-copy">
                        <strong>{peer.deviceName}</strong>
                        <small>
                          {peerStatuses[peer.peerId] === 'connected'
                            ? `${peerRoutes[peer.peerId] ?? 'Direct connection ready'}`
                            : 'Connecting…'}
                        </small>
                      </div>
                      <button
                        className="button button-danger"
                        type="button"
                        onClick={() => disconnectPeer(peer.peerId)}
                      >
                        Disconnect
                      </button>
                    </article>
                  ))}
                </div>
              </section>
            )}

            <section className="panel send-panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">SEND FILES</p>
              <h2>Drop. Choose. Send.</h2>
            </div>
            <span className="feature-icon">↗</span>
          </div>
          <div
            className="drop-zone"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              setSelectedFiles((current) => [...current, ...Array.from(event.dataTransfer.files)])
            }}
          >
            <span className="drop-icon">⇧</span>
            <strong>Drop files here</strong>
            <span>or pick files or a whole folder</span>
            <div className="pick-actions">
              <button className="button button-secondary" type="button" onClick={() => fileInputRef.current?.click()}>
                Choose files
              </button>
              <button className="text-button" type="button" onClick={() => folderInputRef.current?.click()}>
                Choose folder
              </button>
            </div>
            <input
              ref={fileInputRef}
              className="visually-hidden"
              type="file"
              multiple
              onChange={(event) => setSelectedFiles(Array.from(event.target.files ?? []))}
            />
            <input
              ref={folderInputRef}
              className="visually-hidden"
              type="file"
              multiple
              onChange={(event) => setSelectedFiles(Array.from(event.target.files ?? []))}
            />
          </div>
          {selectedFiles.length > 0 && (
            <div className="selected-files">
              <div className="selected-summary">
                <strong>{selectedFiles.length} file{selectedFiles.length === 1 ? '' : 's'} selected</strong>
                <span>{formatBytes(selectedFiles.reduce((sum, file) => sum + file.size, 0))}</span>
              </div>
              <ul>
                {selectedFiles.slice(0, 4).map((file, index) => (
                  <li key={`${file.name}-${index}`}>
                    <span>{(file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name}</span>
                    <small>{formatBytes(file.size)}</small>
                  </li>
                ))}
                {selectedFiles.length > 4 && <li className="more-files">and {selectedFiles.length - 4} more</li>}
              </ul>
              <div className="send-controls">
                {selectablePeers.length > 1 ? (
                  <select
                    value={targetPeerId}
                    onChange={(event) => setSelectedPeerId(event.target.value)}
                    aria-label="Send files to"
                  >
                    <option value="" disabled>Choose a device</option>
                    {selectablePeers.map((peer) => (
                      <option key={peer.peerId} value={peer.peerId}>{peer.deviceName}</option>
                    ))}
                  </select>
                ) : selectablePeers.length === 1 ? (
                  <div className="selected-device" aria-label={`Sending to ${selectablePeers[0].deviceName}`}>
                    <span className="selected-device-dot" />
                    <strong>{selectablePeers[0].deviceName}</strong>
                  </div>
                ) : (
                  <span className="target-hint">Connect a device before sending files.</span>
                )}
                <button
                  className="button button-primary"
                  type="button"
                  onClick={() => void handleSendFiles()}
                  disabled={!targetPeerId}
                >
                  Send files
                </button>
              </div>
            </div>
          )}
            </section>
          </div>
        </>
      )}

      {activeView === 'tools' && (
        <section className="tools-grid">
        <section className="panel tool-panel clipboard-panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">CLIPBOARD</p>
              <h2>Share a snippet</h2>
            </div>
            <span className="feature-icon">▤</span>
          </div>
          <textarea
            value={clipboardText}
            onChange={(event) => setClipboardText(event.target.value)}
            placeholder="Paste a link, note, or code snippet…"
            rows={4}
          />
          <div className="tool-actions">
            <button className="text-button" type="button" onClick={() => void readClipboard()}>
              Read this device’s clipboard
            </button>
            <button
              className="button button-secondary"
              type="button"
              disabled={!targetPeerId || !clipboardText.trim()}
              onClick={() => {
                try {
                  transferManager.sendClipboard(targetPeerId, clipboardText)
                  showNotice('Snippet sent. The other device must choose to copy it.')
                } catch (error) {
                  showNotice(error instanceof Error ? error.message : 'Could not share the clipboard.')
                }
              }}
            >
              Send snippet
            </button>
          </div>
        </section>

        <section className="panel tool-panel mirror-panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">SCREEN + AUDIO</p>
              <h2>Mirror a screen</h2>
            </div>
            <span className="feature-icon">▣</span>
          </div>
          <p className="tool-description">
            Share a display with a connected device. Your browser will ask you to choose what to share.
          </p>
          <div className="tool-actions">
            {activeSharePeerId ? (
              <button
                className="button button-danger"
                type="button"
                onClick={() => void stopScreenShare(activeSharePeerId)}
              >
                Stop sharing
              </button>
            ) : (
              <>
                {selectablePeers.length > 1 ? (
                  <select
                    value={targetPeerId}
                    onChange={(event) => setSelectedPeerId(event.target.value)}
                    aria-label="Mirror to"
                  >
                    <option value="" disabled>Choose a device</option>
                    {selectablePeers.map((peer) => (
                      <option key={peer.peerId} value={peer.peerId}>{peer.deviceName}</option>
                    ))}
                  </select>
                ) : selectablePeers.length === 1 ? (
                  <div className="selected-device" aria-label={`Sharing with ${selectablePeers[0].deviceName}`}>
                    <span className="selected-device-dot" />
                    <strong>{selectablePeers[0].deviceName}</strong>
                  </div>
                ) : (
                  <span className="target-hint">Connect a device to share your screen.</span>
                )}
                {selectablePeers.length > 0 && (
                  <button
                    className="button button-secondary"
                    type="button"
                    disabled={!targetPeerId}
                    onClick={() => void startScreenShare(targetPeerId)}
                  >
                    Share screen
                  </button>
                )}
              </>
            )}
          </div>
        </section>
        </section>
      )}

      {activeView === 'files' && visibleTransfers.length > 0 && (
        <section className="panel transfers-panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">ACTIVITY</p>
              <h2>Transfers</h2>
            </div>
          </div>
          <div className="transfer-list">
            {visibleTransfers.map((transfer) => {
              const peer = peers.find((item) => item.peerId === transfer.peerId)
              const supportsFolderSaving = typeof (window as {
                showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>
              }).showDirectoryPicker === 'function'
              const requiresFolderSaving = transfer.totalBytes > MEMORY_DOWNLOAD_LIMIT
              const progress = transfer.totalBytes === 0
                ? 100
                : Math.round(transfer.bytesTransferred / transfer.totalBytes * 100)
              return (
                <article className="transfer-item" key={transfer.transferId}>
                  <div className="transfer-main">
                    <div className="transfer-icon">{transfer.direction === 'sending' ? '↑' : '↓'}</div>
                    <div className="transfer-copy">
                      <strong>{transfer.files.length === 1
                        ? transfer.files[0].name
                        : `${transfer.files.length} files`}</strong>
                      <small>
                        {peer?.deviceName ?? 'Device'} · {transfer.status === 'complete'
                          ? 'Complete'
                          : transfer.status === 'waiting'
                            ? 'Waiting for approval'
                            : transfer.status === 'paused'
                              ? transfer.message ?? 'Paused'
                              : transfer.message ??
                                `${formatBytes(transfer.bytesTransferred)} of ${formatBytes(transfer.totalBytes)} · ${formatSpeed(transfer.speedBytesPerSecond ?? 0)}`}
                      </small>
                    </div>
                    {(transfer.status === 'transferring' || transfer.status === 'paused') && (
                      <button
                        className="text-button"
                        type="button"
                        onClick={() => transferManager.cancel(transfer.transferId)}
                      >
                        Cancel
                      </button>
                    )}
                    {transfer.status === 'complete' && transfer.downloads && (
                      <div className="download-list">
                        {transfer.downloads.map((download) => (
                          <a
                            className="button button-primary download-button"
                            href={download.url}
                            download={download.name}
                            key={download.url}
                            onClick={() => transferManager.releaseDownload(download.url)}
                          >
                            {transfer.downloads?.length === 1
                              ? `Download ${download.name}`
                              : download.name}
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                  {(transfer.status === 'transferring' || transfer.status === 'paused') && (
                    <div
                      className="progress-track"
                      role="progressbar"
                      aria-valuenow={progress}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <span style={{ width: `${progress}%` }} />
                    </div>
                  )}
                  {transfer.direction === 'receiving' &&
                    (transfer.status === 'waiting' || transfer.status === 'paused') && (
                    <div className="offer-actions">
                      <button
                        className="button button-primary"
                        type="button"
                        disabled={
                          transfer.status === 'paused' &&
                          peerStatuses[transfer.peerId] !== 'connected'
                        }
                        onClick={() => void acceptTransfer(
                          transfer,
                          transfer.saveToFolder ||
                            (transfer.status === 'waiting' &&
                              requiresFolderSaving &&
                              supportsFolderSaving)
                            ? 'folder'
                            : 'download',
                        )}
                      >
                        {transfer.status === 'paused'
                          ? transfer.saveToFolder
                            ? 'Resume to folder'
                            : 'Resume transfer'
                          : requiresFolderSaving && supportsFolderSaving
                            ? 'Save to folder'
                          : transfer.files.length === 1
                            ? 'Accept file'
                            : `Accept all ${transfer.files.length} files`}
                      </button>
                      {transfer.status === 'waiting' &&
                        supportsFolderSaving &&
                        !requiresFolderSaving && (
                        <button
                          className="button button-secondary"
                          type="button"
                          onClick={() => void acceptTransfer(transfer, 'folder')}
                        >
                          Save to folder
                        </button>
                      )}
                      {transfer.status === 'waiting' && (
                        <button
                          className="text-button"
                          type="button"
                          onClick={() => transferManager.decline(transfer.transferId)}
                        >
                          Decline
                        </button>
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </section>
      )}

      {activeView === 'tools' && Object.keys(remoteStreams).length > 0 && (
        <section className="panel mirror-output">
          <div className="section-heading">
            <div>
              <p className="eyebrow">INCOMING MIRROR</p>
              <h2>Shared screens</h2>
            </div>
          </div>
          <div className="mirror-streams">
            {Object.entries(remoteStreams).map(([remotePeerId, stream]) => (
              <article key={remotePeerId} className="remote-screen">
                <video
                  autoPlay
                  playsInline
                  controls
                  ref={(video) => {
                    if (video && video.srcObject !== stream) video.srcObject = stream
                  }}
                />
                <span>{peers.find((peer) => peer.peerId === remotePeerId)?.deviceName ?? 'Nearby device'}</span>
              </article>
            ))}
          </div>
        </section>
      )}

      {activeView === 'files' && pendingTransfers.length > 0 && (
        <p className="privacy-note">
          Incoming files are never saved until you accept a transfer.
        </p>
      )}

      {notice && <div className="toast" role="status">{notice}</div>}

      {incomingClipboard && (
        <div className="modal-backdrop" role="presentation">
          <section className="clipboard-modal" role="dialog" aria-modal="true" aria-labelledby="clipboard-title">
            <p className="eyebrow">INCOMING SNIPPET</p>
            <h2 id="clipboard-title">Copy shared text?</h2>
            <p className="modal-subtitle">
              {peers.find((peer) => peer.peerId === incomingClipboard.peerId)?.deviceName ?? 'A nearby device'} shared text with you.
            </p>
            <textarea readOnly value={incomingClipboard.text} rows={6} />
            <div className="tool-actions">
              <button className="text-button" type="button" onClick={() => setIncomingClipboard(null)}>
                Dismiss
              </button>
              <button className="button button-primary" type="button" onClick={() => void copyIncomingClipboard()}>
                Copy to clipboard
              </button>
            </div>
          </section>
        </div>
      )}

      {showRoomQr && roomCode && (
        <div className="modal-backdrop" role="presentation">
          <section className="clipboard-modal qr-modal" role="dialog" aria-modal="true" aria-labelledby="room-qr-title">
            <p className="eyebrow">QUICK PAIR</p>
            <h2 id="room-qr-title">Scan to join this room</h2>
            <p className="modal-subtitle">
              Scan with another device, then tap Join.
            </p>
            <div className="qr-code-wrap">
              <QRCodeSVG
                value={`${window.location.origin}/?code=${roomCode}`}
                size={208}
                bgColor="#ffffff"
                fgColor="#10241d"
                level="M"
              />
            </div>
            <div className="tool-actions">
              <button className="text-button" type="button" onClick={() => setShowRoomQr(false)}>
                Close
              </button>
              <button
                className="button button-primary"
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(`${window.location.origin}/?code=${roomCode}`)
                    .then(() => showNotice('Pairing link copied.'))
                    .catch(() => showNotice('Could not access the clipboard.'))
                }}
              >
                Copy pairing link
              </button>
            </div>
          </section>
        </div>
      )}

      <footer className="footer">
        <span className="footer-note">LAN Bridge <span aria-hidden="true">·</span> Peer-to-peer</span>
        <div
          className={`footer-visitors footer-visitors-${visitorCountStatus}`}
          title={visitorCountStatus === 'setup'
            ? 'Configure the Upstash Redis variables on the signaling server to show visitor statistics.'
            : 'Counts unique browsers. Clearing browser storage may count as a new visitor.'}
          aria-live="polite"
        >
          <span className="footer-visitors-dot" aria-hidden="true" />
          <span>Visitors</span>
          <strong>
            {visitorCountStatus === 'ready'
              ? visitorCount?.toLocaleString()
              : visitorCountStatus === 'loading' ? '…' : '—'}
          </strong>
        </div>
        <a
          className="footer-credit"
          href="https://github.com/Ankushkr14"
          target="_blank"
          rel="noreferrer"
        >
          <span>By</span>
          <strong>Ankush</strong>
          <span className="footer-credit-arrow" aria-hidden="true">↗</span>
        </a>
      </footer>
    </main>
  )
}

function App() {
  const [showWorkspace, setShowWorkspace] = useState(() => isWorkspaceRoute(true))
  const [theme, setTheme] = useState<Theme>(getInitialTheme)
  const [isSwitchingPage, setIsSwitchingPage] = useState(false)
  const [switchingToWorkspace, setSwitchingToWorkspace] = useState(true)
  const routeRef = useRef(showWorkspace)
  const transitionTimerRef = useRef<number | null>(null)
  const { count: visitorCount, status: visitorCountStatus } = useVisitorCount()

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  }, [theme])

  useEffect(() => {
    const route = showWorkspace ? 'app' : 'home'
    if (window.history.state?.lanBridgeRoute !== route) {
      window.history.replaceState({ lanBridgeRoute: route }, '', window.location.href)
    }
    window.localStorage.setItem(HAS_VISITED_SITE_STORAGE_KEY, 'true')
  }, [])

  const transitionTo = useCallback((nextRoute: boolean, url?: string) => {
    if (transitionTimerRef.current !== null) {
      window.clearTimeout(transitionTimerRef.current)
    }
    setSwitchingToWorkspace(nextRoute)
    setIsSwitchingPage(true)
    transitionTimerRef.current = window.setTimeout(() => {
      if (url) {
        window.history.pushState(
          { lanBridgeRoute: nextRoute ? 'app' : 'home' },
          '',
          url,
        )
      }
      routeRef.current = nextRoute
      setShowWorkspace(nextRoute)
      setIsSwitchingPage(false)
      window.scrollTo(0, 0)
      transitionTimerRef.current = null
    }, 280)
  }, [])

  useEffect(() => {
    const syncRoute = () => {
      const nextRoute = isWorkspaceRoute()
      if (nextRoute !== routeRef.current) transitionTo(nextRoute)
    }
    window.addEventListener('hashchange', syncRoute)
    window.addEventListener('popstate', syncRoute)
    return () => {
      window.removeEventListener('hashchange', syncRoute)
      window.removeEventListener('popstate', syncRoute)
      if (transitionTimerRef.current !== null) {
        window.clearTimeout(transitionTimerRef.current)
      }
    }
  }, [transitionTo])

  const openWorkspace = () => {
    transitionTo(true, '#app')
  }
  const openHome = () => {
    transitionTo(false, '#home')
  }
  const toggleTheme = () => {
    setTheme((currentTheme) => currentTheme === 'light' ? 'dark' : 'light')
  }

  return showWorkspace ? (
    <>
      <Workspace
        visitorCount={visitorCount}
        visitorCountStatus={visitorCountStatus}
        theme={theme}
        onToggleTheme={toggleTheme}
        onHome={openHome}
      />
      {isSwitchingPage && (
        <div className="page-loading-screen" role="status" aria-live="polite">
          <BrandMark />
          <span className="page-loading-spinner" aria-hidden="true" />
          <strong>{switchingToWorkspace ? 'Opening your workspace' : 'Loading the home page'}</strong>
          <span>Please wait a moment.</span>
        </div>
      )}
    </>
  ) : (
    <>
      <HomePage
        visitorCount={visitorCount}
        visitorCountStatus={visitorCountStatus}
        theme={theme}
        onToggleTheme={toggleTheme}
        onStartSharing={openWorkspace}
      />
      {isSwitchingPage && (
        <div className="page-loading-screen" role="status" aria-live="polite">
          <BrandMark />
          <span className="page-loading-spinner" aria-hidden="true" />
          <strong>{switchingToWorkspace ? 'Opening your workspace' : 'Loading the home page'}</strong>
          <span>Please wait a moment.</span>
        </div>
      )}
    </>
  )
}

export default App
