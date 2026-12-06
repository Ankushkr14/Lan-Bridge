import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  FrameType,
  FRAME_HEADER_SIZE,
  type ControlMessage,
  type FileManifest,
} from '@lan-bridge/shared'
import { createRandomId } from '../utils/randomId'
import {
  deleteIncomingResume,
  deleteOutgoingResume,
  deleteResumeData,
  getResumeFile,
  getResumeOffset,
  listIncomingResumes,
  listOutgoingResumes,
  saveIncomingResume,
  saveOutgoingResume,
  type OutgoingResumeRecord,
  supportsPersistentStorage,
} from './ResumeStore'

export type TransferStatus =
  | 'waiting'
  | 'transferring'
  | 'paused'
  | 'complete'
  | 'declined'
  | 'cancelled'
  | 'error'

export interface TransferView {
  transferId: string
  peerId: string
  files: FileManifest[]
  direction: 'sending' | 'receiving'
  status: TransferStatus
  bytesTransferred: number
  totalBytes: number
  speedBytesPerSecond?: number
  message?: string
  saveToFolder?: boolean
  downloads?: TransferDownload[]
}

export interface TransferDownload {
  name: string
  url: string
}

interface IncomingTransfer {
  transferId: string
  peerId: string
  senderDeviceId: string
  channel?: RTCDataChannel
  files: FileManifest[]
  sink?: ReceiveSink
  accepting: boolean
  saveToFolder: boolean
  nextFileIndex: number
  offsets: Map<number, bigint>
  lastProgressAckBytes: bigint
  lastProgressAckAt: number
}

interface OutgoingTransfer {
  peerId: string
  peerDeviceId: string
  channel?: RTCDataChannel
  files?: File[]
  sourceSignature: string
  cancelled: boolean
  abortController: AbortController
  generation: number
}

interface TransferRateSample {
  bytes: number
  timestamp: number
  smoothedRate: number
}

interface ReceiveSink {
  write(file: FileManifest, chunk: ArrayBuffer, offset: bigint): Promise<void>
  finishFile(file: FileManifest): Promise<void>
  getOffsets(): Promise<bigint[]>
  finishBatch(): Promise<TransferDownload[] | null>
  pause(): Promise<void>
  cancel(): Promise<void>
}

const CHUNK_LIMIT = 64 * 1024
const HIGH_WATER_MARK = 8 * 1024 * 1024
const LOW_WATER_MARK = 2 * 1024 * 1024
export const MEMORY_DOWNLOAD_LIMIT = 100 * 1024 * 1024
const CONTROL_MESSAGE_LIMIT = 48 * 1024
const MAX_FILE_COUNT = 1000
const PROGRESS_ACK_INTERVAL_MS = 200
const PROGRESS_ACK_INTERVAL_BYTES = 256 * 1024

function totalSize(files: FileManifest[]): number {
  return files.reduce((total, file) => total + Number(file.size), 0)
}

function safeRelativePath(value: string): string {
  const parts = value.replace(/\\/g, '/').split('/')
    .filter((part) => part && part !== '.' && part !== '..' && !part.includes(':'))
  return parts.join('/') || 'file'
}

function sanitizedFiles(files: File[]): FileManifest[] {
  return files.map((file, index) => {
    const relativePath =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    const safePath = safeRelativePath(relativePath)
    return {
      index,
      name: safePath.split('/').pop() || 'file',
      relativePath: safePath,
      size: String(file.size),
      mimeType: file.type || 'application/octet-stream',
    }
  })
}

function sourceSignature(files: File[]): string {
  return JSON.stringify(files.map((file) => ({
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    size: file.size,
    lastModified: file.lastModified,
    type: file.type,
  })))
}

function manifestsMatch(left: FileManifest[], right: FileManifest[]): boolean {
  return left.length === right.length && left.every((file, index) => {
    const other = right[index]
    return file.index === other.index &&
      file.name === other.name &&
      file.relativePath === other.relativePath &&
      file.size === other.size &&
      file.mimeType === other.mimeType
  })
}

function parseResumeOffsets(value: unknown, files: FileManifest[]): bigint[] {
  if (value === undefined) return files.map(() => 0n)
  if (!Array.isArray(value) || value.length !== files.length) {
    throw new Error('The receiver sent invalid resume offsets.')
  }
  return value.map((entry: unknown, index: number) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('fileIndex' in entry) ||
      entry.fileIndex !== index ||
      !('offset' in entry) ||
      typeof entry.offset !== 'string' ||
      !/^\d+$/.test(entry.offset)
    ) {
      throw new Error('The receiver sent invalid resume offsets.')
    }
    const offset = BigInt(entry.offset)
    if (offset > BigInt(files[index].size)) {
      throw new Error('The receiver resume offset exceeds the file size.')
    }
    return offset
  })
}

function makeTransferId(): string {
  return createRandomId()
}

export class FileTransferManager {
  private readonly channels = new Map<string, RTCDataChannel>()
  private readonly peerDeviceIds = new Map<string, string>()
  private readonly channelRebinds = new Map<string, Promise<void>>()
  private readonly incoming = new Map<string, IncomingTransfer>()
  private readonly outgoing = new Map<string, OutgoingTransfer>()
  private readonly onTransfer: (transfer: TransferView) => void
  private readonly onIncomingOffer: (transfer: TransferView) => void
  private readonly onClipboardText: (peerId: string, text: string) => void
  private readonly onError: (message: string) => void
  private readonly localDeviceId: string
  private readonly views = new Map<string, TransferView>()
  private readonly progressRates = new Map<string, TransferRateSample>()
  private initializationPromise?: Promise<void>
  private receiveQueue = Promise.resolve()

  constructor(
    onTransfer: (transfer: TransferView) => void,
    onIncomingOffer: (transfer: TransferView) => void,
    onClipboardText: (peerId: string, text: string) => void,
    onError: (message: string) => void,
    localDeviceId: string,
  ) {
    this.onTransfer = onTransfer
    this.onIncomingOffer = onIncomingOffer
    this.onClipboardText = onClipboardText
    this.onError = onError
    this.localDeviceId = localDeviceId
  }

  initialize(): Promise<void> {
    if (!this.initializationPromise) {
      this.initializationPromise = this.restorePendingTransfers().catch((error: unknown) => {
        this.initializationPromise = undefined
        throw error
      })
    }
    return this.initializationPromise
  }

  attachChannel(peerId: string, channel: RTCDataChannel, peerDeviceId: string | null): void {
    this.channels.set(peerId, channel)
    if (peerDeviceId) this.peerDeviceIds.set(peerId, peerDeviceId)
    else this.peerDeviceIds.delete(peerId)
    for (const transfer of this.incoming.values()) {
      if (transfer.senderDeviceId !== peerDeviceId) continue
      const previousChannel = transfer.channel
      transfer.peerId = peerId
      transfer.channel = channel
      const current = this.views.get(transfer.transferId)
      if (previousChannel && previousChannel !== channel) {
        if (current) {
          this.update({
            ...current,
            peerId,
            status: 'paused',
            speedBytesPerSecond: 0,
            message: 'Reconnecting and saving progress.',
          })
        }
        if (transfer.sink) {
          const rebind = this.receiveQueue.then(async () => {
            await transfer.sink?.pause()
            const offsets = await transfer.sink?.getOffsets() ?? []
            transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
            const view = this.views.get(transfer.transferId)
            if (view) {
              this.update({
                ...view,
                status: 'paused',
                bytesTransferred: Number(offsets.reduce((sum, offset) => sum + offset, 0n)),
                speedBytesPerSecond: 0,
                message: 'Connection restored. Resume to continue.',
              })
            }
            this.resetProgressRate(
              transfer.transferId,
              Number(offsets.reduce((sum, offset) => sum + offset, 0n)),
            )
          }).catch((error: unknown) => {
            this.onError(error instanceof Error ? error.message : 'Could not save transfer progress.')
          })
          this.receiveQueue = rebind
          this.channelRebinds.set(transfer.transferId, rebind)
        }
      } else if (current) {
        this.update({ ...current, peerId })
      }
    }
    for (const [transferId, transfer] of this.outgoing) {
      if (transfer.peerDeviceId !== peerDeviceId) continue
      const previousChannel = transfer.channel
      if (previousChannel && previousChannel !== channel) {
        transfer.generation += 1
        transfer.abortController.abort()
        transfer.abortController = new AbortController()
      }
      transfer.peerId = peerId
      transfer.channel = channel
      const current = this.views.get(transferId)
      if (current) {
        this.update({
          ...current,
          peerId,
          ...(previousChannel && previousChannel !== channel
            ? {
              status: 'paused',
              speedBytesPerSecond: 0,
              message: 'Connection restored. Waiting for the receiver to resume.',
            }
            : {}),
        })
        if (previousChannel && previousChannel !== channel) {
          this.resetProgressRate(transferId, current.bytesTransferred)
        }
      }
    }
    channel.addEventListener('message', (event) => {
      this.receiveQueue = this.receiveQueue
        .then(async () => {
          await this.initialize()
          await this.handleData(peerId, channel, event.data)
        })
        .catch(async (error: unknown) => {
          if (typeof event.data === 'string') {
            this.onError(error instanceof Error ? error.message : 'Could not process peer message.')
            return
          }
          try {
            await this.failIncoming(peerId, channel, error)
          } catch (failure) {
            this.onError(
              failure instanceof Error
                ? failure.message
                : 'Could not save or clean up the interrupted transfer.',
            )
          }
        })
    })
    channel.addEventListener('close', () => {
      if (this.channels.get(peerId) === channel) {
        this.channels.delete(peerId)
        this.peerDeviceIds.delete(peerId)
      }
      this.receiveQueue = this.receiveQueue
        .then(() => this.pausePeer(peerDeviceId, peerId, channel))
        .catch((error: unknown) => {
          this.onError(error instanceof Error ? error.message : 'Could not save transfer progress.')
        })
    })
    channel.addEventListener('open', () => {
      void this.handleChannelOpen(peerId, peerDeviceId, channel).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not resume the transfer.')
      })
    })
    if (channel.readyState === 'open') {
      void this.handleChannelOpen(peerId, peerDeviceId, channel).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not resume the transfer.')
      })
    }
  }

  private async restorePendingTransfers(): Promise<void> {
    const [incomingRecords, outgoingRecords] = await Promise.all([
      listIncomingResumes(),
      listOutgoingResumes(),
    ])

    for (const record of incomingRecords) {
      try {
        const offsets = await Promise.all(
          record.files.map((file) => getResumeOffset(record.transferId, file.index)),
        )
        if (offsets.some((offset, index) => offset > BigInt(record.files[index].size))) {
          throw new Error('Saved progress exceeds the offered file size.')
        }
        const incoming: IncomingTransfer = {
          transferId: record.transferId,
          peerId: '',
          senderDeviceId: record.senderDeviceId,
          files: record.files,
          accepting: false,
          saveToFolder: record.saveToFolder,
          nextFileIndex: 0,
          offsets: new Map(offsets.map((offset, index) => [index, offset])),
          lastProgressAckBytes: offsets.reduce((sum, offset) => sum + offset, 0n),
          lastProgressAckAt: performance.now(),
        }
        this.incoming.set(record.transferId, incoming)
        this.update({
          transferId: record.transferId,
          peerId: '',
          files: record.files,
          direction: 'receiving',
          status: 'paused',
          bytesTransferred: Number(offsets.reduce((sum, offset) => sum + offset, 0n)),
          totalBytes: totalSize(record.files),
          saveToFolder: record.saveToFolder,
          message: 'Reconnect the sender and resume this transfer.',
        })
      } catch (error) {
        this.onError(
          error instanceof Error
            ? `Could not restore a paused receive: ${error.message}`
            : 'Could not restore a paused receive.',
        )
      }
    }

    for (const record of outgoingRecords) {
      const transfer: OutgoingTransfer = {
        peerId: '',
        peerDeviceId: record.peerDeviceId,
        files: undefined,
        sourceSignature: record.sourceSignature,
        cancelled: false,
        abortController: new AbortController(),
        generation: 0,
      }
      this.outgoing.set(record.transferId, transfer)
      this.update({
        transferId: record.transferId,
        peerId: '',
        files: record.files,
        direction: 'sending',
        status: 'paused',
        bytesTransferred: 0,
        totalBytes: totalSize(record.files),
        message: 'Select the original files again, then send to resume.',
      })
    }
  }

  private async handleChannelOpen(
    peerId: string,
    peerDeviceId: string | null,
    channel: RTCDataChannel,
  ): Promise<void> {
    await this.initialize()
    for (const transfer of this.incoming.values()) {
      if (transfer.senderDeviceId !== peerDeviceId) continue
      if (!transfer.channel) {
        transfer.peerId = peerId
        transfer.channel = channel
        const view = this.views.get(transfer.transferId)
        if (view) this.update({ ...view, peerId })
      }
      if (transfer.channel !== channel) continue
      const rebind = this.channelRebinds.get(transfer.transferId)
      if (rebind) {
        try {
          await rebind
        } finally {
          if (this.channelRebinds.get(transfer.transferId) === rebind) {
            this.channelRebinds.delete(transfer.transferId)
          }
        }
      }
      if (
        transfer.sink &&
        this.views.get(transfer.transferId)?.status === 'paused'
      ) {
        await this.resumeIncoming(transfer)
      }
    }
    for (const [transferId, transfer] of this.outgoing) {
      if (transfer.peerDeviceId !== peerDeviceId || transfer.channel) continue
      transfer.peerId = peerId
      transfer.channel = channel
      const view = this.views.get(transferId)
      if (view) this.update({ ...view, peerId })
    }
  }

  private async pausePeer(
    peerDeviceId: string | null,
    peerId: string,
    channel: RTCDataChannel,
  ): Promise<void> {
    for (const transfer of this.incoming.values()) {
      if (transfer.senderDeviceId !== peerDeviceId || transfer.channel !== channel) continue
      transfer.channel = undefined
      if (transfer.sink) {
        await transfer.sink.pause()
        const offsets = await transfer.sink.getOffsets()
        transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
      }
      const view = this.views.get(transfer.transferId)
      if (view) {
        const bytesTransferred = Number(
          Array.from(transfer.offsets.values()).reduce((sum, offset) => sum + offset, 0n),
        )
        this.update({
          ...view,
          peerId: '',
          status: 'paused',
          bytesTransferred,
          speedBytesPerSecond: 0,
          message: 'Connection lost. Progress is saved; reconnect to resume.',
        })
        this.resetProgressRate(transfer.transferId, bytesTransferred)
      }
    }
    for (const [transferId, transfer] of this.outgoing) {
      if (transfer.peerDeviceId !== peerDeviceId || transfer.channel !== channel) continue
      transfer.channel = undefined
      const view = this.views.get(transferId)
      if (view && view.status !== 'complete' && view.status !== 'cancelled') {
        this.update({
          ...view,
          peerId: '',
          status: 'paused',
          speedBytesPerSecond: 0,
          message: 'Connection lost. Reconnect to resume sending.',
        })
        this.resetProgressRate(transferId, view.bytesTransferred)
      }
    }
    if (this.channels.get(peerId) === channel) this.channels.delete(peerId)
  }

  private async resumeIncoming(transfer: IncomingTransfer): Promise<void> {
    const channel = transfer.channel
    if (!transfer.sink || !channel || channel.readyState !== 'open' || transfer.accepting) return
    transfer.accepting = true
    try {
      const offsets = await transfer.sink.getOffsets()
      transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
      this.sendResumeAccept(transfer, offsets)
    } finally {
      transfer.accepting = false
    }
  }

  private sendResumeAccept(transfer: IncomingTransfer, offsets: bigint[]): void {
    if (!transfer.channel || transfer.channel.readyState !== 'open') {
      throw new Error('Reconnect to the sending device before resuming.')
    }
    transfer.nextFileIndex = 0
    const bytesTransferred = Number(offsets.reduce((sum, offset) => sum + offset, 0n))
    this.resetProgressRate(transfer.transferId, bytesTransferred)
    transfer.lastProgressAckBytes = BigInt(bytesTransferred)
    transfer.lastProgressAckAt = performance.now()
    this.sendControl(transfer.channel, {
      type: 'FILE_BATCH_ACCEPT',
      transferId: transfer.transferId,
      offsets: offsets.map((offset, fileIndex) => ({
        fileIndex,
        offset: offset.toString(),
      })),
    })
    const view = this.views.get(transfer.transferId)
    if (view) {
      this.update({
        ...view,
        peerId: transfer.peerId,
        status: 'transferring',
        bytesTransferred,
        speedBytesPerSecond: 0,
        saveToFolder: transfer.saveToFolder,
        message: 'Waiting for the sender to resume.',
      })
    }
  }

  private receivedByteCount(transfer: IncomingTransfer): bigint {
    return Array.from(transfer.offsets.values()).reduce((sum, offset) => sum + offset, 0n)
  }

  private sendProgressAck(
    transfer: IncomingTransfer,
    channel: RTCDataChannel,
    force = false,
  ): void {
    const bytesReceived = this.receivedByteCount(transfer)
    const now = performance.now()
    if (
      !force &&
      bytesReceived - transfer.lastProgressAckBytes < BigInt(PROGRESS_ACK_INTERVAL_BYTES) &&
      now - transfer.lastProgressAckAt < PROGRESS_ACK_INTERVAL_MS
    ) return
    this.sendControl(channel, {
      type: 'FILE_BATCH_PROGRESS',
      transferId: transfer.transferId,
      bytesReceived: bytesReceived.toString(),
    })
    transfer.lastProgressAckBytes = bytesReceived
    transfer.lastProgressAckAt = now
  }

  private resetProgressRate(transferId: string, bytes: number): void {
    this.progressRates.set(transferId, {
      bytes,
      timestamp: performance.now(),
      smoothedRate: 0,
    })
  }

  private updateTransferProgress(transferId: string, bytes: number): void {
    const view = this.views.get(transferId)
    if (!view) return
    const now = performance.now()
    const previous = this.progressRates.get(transferId)
    let smoothedRate = 0
    if (previous && bytes >= previous.bytes) {
      const elapsed = (now - previous.timestamp) / 1000
      if (elapsed > 0) {
        const instantaneousRate = (bytes - previous.bytes) / elapsed
        const smoothing = 1 - Math.exp(-elapsed / 0.75)
        smoothedRate = previous.smoothedRate +
          (instantaneousRate - previous.smoothedRate) * smoothing
      } else {
        smoothedRate = previous.smoothedRate
      }
    }
    this.progressRates.set(transferId, {
      bytes,
      timestamp: now,
      smoothedRate,
    })
    this.update({
      ...view,
      bytesTransferred: Math.min(view.totalBytes, bytes),
      speedBytesPerSecond: smoothedRate,
    })
  }

  private async removeIncomingResume(transferId: string): Promise<void> {
    if (supportsPersistentStorage()) await deleteResumeData(transferId)
    await deleteIncomingResume(transferId)
  }

  async offerFiles(peerId: string, peerDeviceId: string, files: File[]): Promise<string> {
    await this.initialize()
    const channel = this.openChannel(peerId)
    if (files.length === 0) throw new Error('Choose at least one file.')
    if (files.length > MAX_FILE_COUNT) {
      throw new Error(`Choose ${MAX_FILE_COUNT} files or fewer per transfer.`)
    }

    const filesManifest = sanitizedFiles(files)
    const signature = sourceSignature(files)
    const pendingResume = Array.from(this.outgoing.entries())
      .find(([, transfer]) => transfer.peerDeviceId === peerDeviceId)
    if (pendingResume && pendingResume[1].sourceSignature !== signature) {
      throw new Error('Select the same files as the paused transfer to resume it, or cancel that transfer first.')
    }
    if (Array.from(this.views.values()).some((view) =>
      view.peerId === peerId &&
      view.direction === 'sending' &&
      (view.status === 'waiting' || view.status === 'transferring'))) {
      throw new Error('Finish or cancel the current transfer before starting another.')
    }

    const transferId = pendingResume?.[0] ?? makeTransferId()
    const view: TransferView = {
      transferId,
      peerId,
      files: filesManifest,
      direction: 'sending',
      status: 'waiting',
      bytesTransferred: 0,
      totalBytes: totalSize(filesManifest),
    }
    if (new TextEncoder().encode(JSON.stringify({
      type: 'FILE_BATCH_OFFER',
      transferId,
      senderDeviceId: this.localDeviceId,
      files: filesManifest,
    })).byteLength > CONTROL_MESSAGE_LIMIT) {
      throw new Error('This selection has too many long file names. Send it in smaller batches.')
    }

    const transfer: OutgoingTransfer = {
      peerId,
      peerDeviceId,
      channel,
      files,
      sourceSignature: signature,
      cancelled: false,
      abortController: new AbortController(),
      generation: 0,
    }
    const resumeRecord: OutgoingResumeRecord = {
      transferId,
      peerDeviceId,
      files: filesManifest,
      sourceSignature: signature,
      savedAt: Date.now(),
    }
    await saveOutgoingResume(resumeRecord)
    this.outgoing.set(transferId, transfer)
    this.update(view)
    try {
      this.sendControl(channel, {
        type: 'FILE_BATCH_OFFER',
        transferId,
        senderDeviceId: this.localDeviceId,
        files: filesManifest,
      })
    } catch (error) {
      this.setStatus(transferId, 'paused', 'Waiting to reconnect.')
      throw error
    }
    return transferId
  }

  async accept(transferId: string, mode: 'folder' | 'download'): Promise<void> {
    await this.initialize()
    const transfer = this.incoming.get(transferId)
    if (!transfer) throw new Error('This transfer is no longer available.')
    if (transfer.accepting) return
    if (transfer.sink) {
      const rebind = this.channelRebinds.get(transferId)
      if (rebind) {
        await rebind
        if (this.channelRebinds.get(transferId) === rebind) {
          this.channelRebinds.delete(transferId)
        }
      }
      await this.resumeIncoming(transfer)
      return
    }
    if (!transfer.channel || transfer.channel.readyState !== 'open') {
      throw new Error('Reconnect to the sending device before resuming.')
    }
    const showDirectoryPicker = (window as {
      showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>
    }).showDirectoryPicker
    const needsFolderSink =
      transfer.saveToFolder || mode === 'folder' || totalSize(transfer.files) > MEMORY_DOWNLOAD_LIMIT
    if (needsFolderSink && typeof showDirectoryPicker !== 'function') {
      if (totalSize(transfer.files) > MEMORY_DOWNLOAD_LIMIT) {
        throw new Error(
          'Transfers above 100 MiB need folder saving. Open LAN Bridge over HTTPS in a browser that supports saving to a folder, or send smaller batches.',
        )
      }
      throw new Error('Folder saving is not supported in this browser.')
    }

    transfer.accepting = true
    let sink: ReceiveSink | undefined
    const hadSavedProgress = this.views.get(transferId)?.status === 'paused'
    try {
      const outputDirectory = needsFolderSink
        ? await showDirectoryPicker?.call(window)
        : undefined
      if (supportsPersistentStorage()) {
        await saveIncomingResume({
          transferId,
          senderDeviceId: transfer.senderDeviceId,
          files: transfer.files,
          savedAt: Date.now(),
          saveToFolder: needsFolderSink,
        })
        sink = await createResumableSink(transferId, transfer.files, outputDirectory)
      } else {
        sink = outputDirectory
          ? await createDirectorySink(outputDirectory, transfer.files)
          : createDownloadSink(transfer.files)
      }
      transfer.sink = sink
      transfer.saveToFolder = needsFolderSink
      const offsets = await sink.getOffsets()
      transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
      this.sendResumeAccept(transfer, offsets)
      transfer.accepting = false
    } catch (error) {
      transfer.accepting = false
      transfer.sink = sink
      if (sink) {
        try {
          await sink.pause()
        } catch (cleanupError) {
          this.onError(
            cleanupError instanceof Error
              ? `Could not save partial progress: ${cleanupError.message}`
              : 'Could not save partial progress.',
          )
        }
      } else if (!hadSavedProgress) {
        try {
          await this.removeIncomingResume(transferId)
        } catch (cleanupError) {
          this.onError(
            cleanupError instanceof Error
              ? `Could not clear partial resume data: ${cleanupError.message}`
              : 'Could not clear partial resume data.',
          )
        }
      }
      throw error
    }
  }

  decline(transferId: string): void {
    const transfer = this.incoming.get(transferId)
    if (!transfer) return
    this.progressRates.delete(transferId)
    if (transfer.channel?.readyState === 'open') {
      try {
        this.sendControl(transfer.channel, { type: 'FILE_BATCH_DECLINE', transferId })
      } catch (error) {
        this.onError(error instanceof Error ? error.message : 'Could not decline the transfer.')
      }
    }
    this.incoming.delete(transferId)
    if (transfer.sink || this.views.get(transferId)?.status === 'paused') {
      void this.removeIncomingResume(transferId).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clear the declined transfer.')
      })
    }
    this.setStatus(transferId, 'declined')
  }

  cancel(transferId: string): void {
    const incoming = this.incoming.get(transferId)
    const outgoing = this.outgoing.get(transferId)
    const channel = incoming?.channel ?? outgoing?.channel
    this.progressRates.delete(transferId)

    if (outgoing) {
      outgoing.cancelled = true
      outgoing.generation += 1
      outgoing.abortController.abort()
      void deleteOutgoingResume(transferId).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clear the paused send state.')
      })
    }
    if (incoming?.sink) {
      void incoming.sink.cancel().then(() => deleteIncomingResume(transferId)).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clean up cancelled files.')
      })
    } else if (incoming) {
      void this.removeIncomingResume(transferId).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clear the cancelled transfer.')
      })
    }
    if (channel?.readyState === 'open') {
      try {
        this.sendControl(channel, { type: 'TRANSFER_CANCEL', transferId })
      } catch (error) {
        this.onError(error instanceof Error ? error.message : 'Could not notify the sender.')
      }
    }
    this.incoming.delete(transferId)
    this.outgoing.delete(transferId)
    this.setStatus(transferId, 'cancelled')
  }

  sendClipboard(peerId: string, text: string): void {
    const channel = this.openChannel(peerId)
    if (new TextEncoder().encode(text).byteLength > CONTROL_MESSAGE_LIMIT) {
      throw new Error('Clipboard text is too large to send as one message.')
    }
    this.sendControl(channel, { type: 'CLIPBOARD_TEXT', text })
  }

  releaseDownload(url: string): void {
    window.setTimeout(() => URL.revokeObjectURL(url), 120_000)
  }

  private async handleData(
    peerId: string,
    channel: RTCDataChannel,
    data: unknown,
  ): Promise<void> {
    if (channel.readyState !== 'open') return
    this.channels.set(peerId, channel)
    if (typeof data === 'string') {
      await this.handleControl(peerId, channel, data)
      return
    }
    if (!(data instanceof ArrayBuffer)) {
      throw new Error('Received an unsupported data-channel frame.')
    }

    const frame = decodeBinaryFrame(data)
    if (!frame || !frame.valid) throw new Error('A received file chunk failed its checksum.')

    const transfer = Array.from(this.incoming.values())
      .find((candidate) =>
        candidate.peerId === peerId &&
        candidate.channel === channel &&
        candidate.sink)
    if (!transfer?.sink) throw new Error('Received file data before accepting a transfer.')
    const file = transfer.files[frame.fileIndex]
    if (!file) throw new Error('Received a chunk for an unknown file.')

    if (frame.frameType === FrameType.DataChunk) {
      if (frame.fileIndex !== transfer.nextFileIndex) {
        throw new Error('Received files out of order.')
      }
      const expectedOffset = transfer.offsets.get(file.index) ?? 0n
      if (
        frame.byteOffset !== expectedOffset ||
        expectedOffset + BigInt(frame.payloadLength) > BigInt(file.size)
      ) {
        throw new Error('Received file chunk at an unexpected offset.')
      }
      await transfer.sink.write(file, frame.payload, frame.byteOffset)
      transfer.offsets.set(file.index, expectedOffset + BigInt(frame.payloadLength))
      this.updateTransferProgress(
        transfer.transferId,
        Number(this.receivedByteCount(transfer)),
      )
      this.sendProgressAck(transfer, channel)
    } else if (frame.frameType === FrameType.FileEOF) {
      if (frame.fileIndex !== transfer.nextFileIndex) {
        throw new Error('Received files out of order.')
      }
      const expectedOffset = transfer.offsets.get(file.index) ?? 0n
      if (frame.byteOffset !== expectedOffset || expectedOffset !== BigInt(file.size)) {
        throw new Error('Received an incomplete file.')
      }
      await transfer.sink.finishFile(file)
      transfer.nextFileIndex += 1
      this.sendProgressAck(transfer, channel, true)
    } else if (frame.frameType === FrameType.BatchComplete) {
      if (transfer.nextFileIndex !== transfer.files.length) {
        throw new Error('Transfer ended before every file was complete.')
      }
      this.sendProgressAck(transfer, channel, true)
      let downloads: TransferDownload[] | null
      try {
        downloads = await transfer.sink.finishBatch()
      } catch (error) {
        const saveError = new Error(
          error instanceof Error ? error.message : 'Could not save the received files.',
        )
        saveError.name = 'FinalSaveError'
        throw saveError
      }
      this.incoming.delete(transfer.transferId)
      const current = this.views.get(transfer.transferId)
      if (current) {
        this.update({
          ...current,
          status: 'complete',
          bytesTransferred: current.totalBytes,
          speedBytesPerSecond: 0,
          message: undefined,
          ...(downloads ? { downloads } : {}),
        })
      }
      this.progressRates.delete(transfer.transferId)
      const cleanupErrors: string[] = []
      try {
        await deleteIncomingResume(transfer.transferId)
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : 'resume metadata')
      }
      if (supportsPersistentStorage()) {
        try {
          await deleteResumeData(transfer.transferId)
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error.message : 'staged data')
        }
      }
      if (cleanupErrors.length) {
        this.onError(`Files were saved, but cleanup failed: ${cleanupErrors.join('; ')}`)
      }
      try {
        this.sendControl(channel, {
          type: 'FILE_BATCH_COMPLETE',
          transferId: transfer.transferId,
        })
      } catch {
        this.onError('Files were saved, but the sender did not receive completion confirmation.')
      }
    } else {
      throw new Error('Received an unknown binary frame type.')
    }
  }

  private async handleControl(
    peerId: string,
    channel: RTCDataChannel,
    raw: string,
  ): Promise<void> {
    let message: ControlMessage
    try {
      message = JSON.parse(raw) as ControlMessage
    } catch {
      throw new Error('Received an invalid data-channel control message.')
    }

    if (message.type === 'CLIPBOARD_TEXT') {
      this.onClipboardText(peerId, message.text)
      return
    }
    if (message.type === 'FILE_BATCH_OFFER') {
      if (
        typeof message.transferId !== 'string' ||
        !message.transferId ||
        typeof message.senderDeviceId !== 'string' ||
        !message.senderDeviceId ||
        !Array.isArray(message.files) ||
        message.files.length === 0 ||
        message.files.length > MAX_FILE_COUNT ||
        message.files.some((file, index) =>
          !file ||
          file.index !== index ||
          typeof file.name !== 'string' ||
          typeof file.relativePath !== 'string' ||
          !/^\d+$/.test(file.size) ||
          !Number.isSafeInteger(Number(file.size)) ||
          !file.relativePath ||
          file.relativePath.length > 1024)
      ) {
        this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
        throw new Error('The peer offered an invalid file list.')
      }

      const safeFiles = message.files.map((file) => ({
        ...file,
        relativePath: safeRelativePath(file.relativePath),
      }))
      const connectedDeviceId = this.peerDeviceIds.get(peerId)
      if (connectedDeviceId && connectedDeviceId !== message.senderDeviceId) {
        this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
        throw new Error('The transfer sender does not match the paired device.')
      }
      const existing = this.incoming.get(message.transferId)
      if (existing) {
        if (
          existing.senderDeviceId !== message.senderDeviceId ||
          !manifestsMatch(existing.files, safeFiles)
        ) {
          this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
          throw new Error('This resume request does not match the saved transfer.')
        }
        existing.peerId = peerId
        existing.channel = channel
        const view = this.views.get(message.transferId)
        if (view) {
          this.update({
            ...view,
            peerId,
            status: 'paused',
            message: 'Previous progress is available. Resume to continue.',
          })
        }
        if (existing.sink) await this.resumeIncoming(existing)
        return
      }

      if (Array.from(this.incoming.values()).some((transfer) =>
        transfer.senderDeviceId === message.senderDeviceId)) {
        this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
        return
      }

      if (!Number.isSafeInteger(totalSize(safeFiles))) {
        this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
        throw new Error('The peer offered a total file size that is too large to represent.')
      }
      const view: TransferView = {
        transferId: message.transferId,
        peerId,
        files: safeFiles,
        direction: 'receiving',
        status: 'waiting',
        bytesTransferred: 0,
        totalBytes: totalSize(safeFiles),
      }
      this.incoming.set(message.transferId, {
        transferId: message.transferId,
        peerId,
        senderDeviceId: message.senderDeviceId,
        channel,
        files: safeFiles,
        accepting: false,
        saveToFolder: false,
        nextFileIndex: 0,
        offsets: new Map(safeFiles.map((file) => [file.index, 0n])),
        lastProgressAckBytes: 0n,
        lastProgressAckAt: performance.now(),
      })
      this.update(view)
      this.onIncomingOffer(view)
      return
    }
    if (message.type === 'FILE_BATCH_ACCEPT') {
      const transfer = this.outgoing.get(message.transferId)
      if (!transfer || transfer.peerId !== peerId || !transfer.files) return
      const offsets = parseResumeOffsets(message.offsets, sanitizedFiles(transfer.files))
      void this.sendFiles(message.transferId, transfer, offsets)
      return
    }
    if (message.type === 'FILE_BATCH_PROGRESS') {
      const transfer = this.outgoing.get(message.transferId)
      const view = this.views.get(message.transferId)
      if (!transfer || transfer.peerId !== peerId || view?.direction !== 'sending') return
      if (
        typeof message.bytesReceived !== 'string' ||
        !/^\d+$/.test(message.bytesReceived)
      ) {
        throw new Error('The receiver sent invalid progress data.')
      }
      const bytesReceived = BigInt(message.bytesReceived)
      if (bytesReceived < BigInt(view.bytesTransferred)) return
      if (bytesReceived > BigInt(view.totalBytes)) {
        throw new Error('The receiver sent an invalid progress total.')
      }
      this.updateTransferProgress(message.transferId, Number(bytesReceived))
      return
    }
    if (message.type === 'FILE_BATCH_DECLINE') {
      this.outgoing.delete(message.transferId)
      this.progressRates.delete(message.transferId)
      void deleteOutgoingResume(message.transferId).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clear the paused send state.')
      })
      this.setStatus(message.transferId, 'declined')
      return
    }
    if (message.type === 'FILE_BATCH_START') {
      this.setStatus(message.transferId, 'transferring')
      return
    }
    if (message.type === 'FILE_BATCH_COMPLETE') {
      this.outgoing.delete(message.transferId)
      this.progressRates.delete(message.transferId)
      void deleteOutgoingResume(message.transferId).catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clear completed transfer state.')
      })
      const view = this.views.get(message.transferId)
      if (view) {
        this.update({
          ...view,
          status: 'complete',
          bytesTransferred: view.totalBytes,
          speedBytesPerSecond: 0,
          message: undefined,
        })
      }
      return
    }
    if (message.type === 'TRANSFER_CANCEL') {
      const incoming = this.incoming.get(message.transferId)
      const outgoing = this.outgoing.get(message.transferId)
      if (incoming?.sink) {
        await incoming.sink.cancel()
        await deleteIncomingResume(message.transferId)
      }
      else if (incoming) await this.removeIncomingResume(message.transferId)
      if (outgoing) {
        outgoing.cancelled = true
        outgoing.generation += 1
        outgoing.abortController.abort()
        await deleteOutgoingResume(message.transferId)
      }
      this.incoming.delete(message.transferId)
      this.outgoing.delete(message.transferId)
      this.progressRates.delete(message.transferId)
      this.setStatus(message.transferId, 'cancelled')
    }
  }

  private async sendFiles(
    transferId: string,
    transfer: OutgoingTransfer,
    resumeOffsets: bigint[],
  ): Promise<void> {
    const channel = transfer.channel
    const files = transfer.files
    if (!channel || !files) return
    const generation = ++transfer.generation
    const view = this.views.get(transferId)
    if (!view) return
    try {
      this.sendControl(channel, { type: 'FILE_BATCH_START', transferId })
      const bytesSent = Number(resumeOffsets.reduce((sum, offset) => sum + offset, 0n))
      this.resetProgressRate(transferId, bytesSent)
      this.update({
        ...view,
        status: 'transferring',
        bytesTransferred: bytesSent,
        speedBytesPerSecond: 0,
        message: undefined,
      })

      const chunkSize = Math.max(1024, CHUNK_LIMIT - FRAME_HEADER_SIZE)
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]
        let offset = Number(resumeOffsets[index])
        while (offset < file.size) {
          if (generation !== transfer.generation) return
          if (transfer.cancelled) return
          await this.waitForBuffer(channel, transfer.abortController.signal)
          const payload = await file.slice(offset, offset + chunkSize).arrayBuffer()
          const frame = encodeBinaryFrame(
            FrameType.DataChunk,
            index,
            BigInt(offset),
            payload,
          )
          channel.send(frame)
          offset += payload.byteLength
        }
        channel.send(encodeBinaryFrame(FrameType.FileEOF, index, BigInt(offset), new ArrayBuffer(0)))
      }
      channel.send(encodeBinaryFrame(FrameType.BatchComplete, 0, 0n, new ArrayBuffer(0)))
    } catch (error) {
      if (generation !== transfer.generation) return
      if (transfer.cancelled) return
      if (channel.readyState !== 'open') {
        const current = this.views.get(transferId)
        if (current) {
          this.update({
            ...current,
            status: 'paused',
            speedBytesPerSecond: 0,
            message: 'Connection lost. Reconnect to resume sending.',
          })
          this.resetProgressRate(transferId, current.bytesTransferred)
        }
        return
      }
      this.outgoing.delete(transferId)
      this.progressRates.delete(transferId)
      try {
        this.sendControl(channel, { type: 'TRANSFER_CANCEL', transferId })
      } catch {
        this.onError('Could not notify the receiver that sending failed.')
      }
      void deleteOutgoingResume(transferId).catch((cleanupError: unknown) => {
        this.onError(cleanupError instanceof Error ? cleanupError.message : 'Could not clear the failed transfer state.')
      })
      this.setStatus(
        transferId,
        'error',
        error instanceof Error ? error.message : 'File transfer failed.',
      )
      this.onError(error instanceof Error ? error.message : 'File transfer failed.')
    }
  }

  private async waitForBuffer(channel: RTCDataChannel, signal: AbortSignal): Promise<void> {
    if (channel.readyState !== 'open') throw new Error('The peer connection closed.')
    if (signal.aborted) throw new Error('Transfer cancelled.')
    if (channel.bufferedAmount <= HIGH_WATER_MARK) return
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK
    await new Promise<void>((resolve, reject) => {
      const onLow = (): void => {
        cleanup()
        resolve()
      }
      const onClose = (): void => {
        cleanup()
        reject(new Error('The peer connection closed during transfer.'))
      }
      const onAbort = (): void => {
        cleanup()
        reject(new Error('Transfer cancelled.'))
      }
      const cleanup = (): void => {
        channel.removeEventListener('bufferedamountlow', onLow)
        channel.removeEventListener('close', onClose)
        signal.removeEventListener('abort', onAbort)
      }
      channel.addEventListener('bufferedamountlow', onLow, { once: true })
      channel.addEventListener('close', onClose, { once: true })
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      else if (channel.readyState !== 'open') onClose()
      else if (channel.bufferedAmount <= LOW_WATER_MARK) onLow()
    })
  }

  private sendControl(channel: RTCDataChannel, message: ControlMessage): void {
    if (channel.readyState !== 'open') throw new Error('The peer connection is not open.')
    const serialized = JSON.stringify(message)
    if (new TextEncoder().encode(serialized).byteLength > CONTROL_MESSAGE_LIMIT) {
      throw new Error('Control message is too large to send.')
    }
    channel.send(serialized)
  }

  private openChannel(peerId: string): RTCDataChannel {
    const channel = this.channels.get(peerId)
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Connect to this device before sharing.')
    }
    return channel
  }

  private update(view: TransferView): void {
    this.views.set(view.transferId, view)
    this.onTransfer(view)
  }

  private setStatus(transferId: string, status: TransferStatus, message?: string): void {
    const view = this.views.get(transferId)
    if (view) this.update({ ...view, status, message })
  }

  private async failIncoming(peerId: string, channel: RTCDataChannel, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : 'Could not receive data.'
    const transfer = Array.from(this.incoming.values())
      .find((candidate) =>
        candidate.peerId === peerId &&
        candidate.channel === channel &&
        candidate.sink)
    if (transfer) {
      if (error instanceof Error && error.name === 'FinalSaveError' && transfer.sink) {
        const offsets = await transfer.sink.getOffsets()
        transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
        if (supportsPersistentStorage()) transfer.sink = undefined
        const view = this.views.get(transfer.transferId)
        if (view) {
          const bytesTransferred = Number(offsets.reduce((sum, offset) => sum + offset, 0n))
          this.update({
            ...view,
            status: 'paused',
            bytesTransferred,
            speedBytesPerSecond: 0,
            message: `All data arrived, but saving failed: ${message}`,
          })
          this.resetProgressRate(transfer.transferId, bytesTransferred)
        }
        this.onError(message)
        return
      }
      if (channel.readyState !== 'open') {
        transfer.channel = undefined
        if (transfer.sink) {
          await transfer.sink.pause()
          const offsets = await transfer.sink.getOffsets()
          transfer.offsets = new Map(offsets.map((offset, index) => [index, offset]))
        }
        const view = this.views.get(transfer.transferId)
        if (view) {
          const bytesTransferred = Number(
            Array.from(transfer.offsets.values()).reduce((sum, offset) => sum + offset, 0n),
          )
          this.update({
            ...view,
            peerId: '',
            status: 'paused',
            bytesTransferred,
            speedBytesPerSecond: 0,
            message: 'Connection lost. Progress is saved; reconnect to resume.',
          })
          this.resetProgressRate(transfer.transferId, bytesTransferred)
        }
        return
      }
      if (transfer.sink) {
        try {
          await transfer.sink.cancel()
          await deleteIncomingResume(transfer.transferId)
        } catch (cleanupError) {
          this.onError(cleanupError instanceof Error ? cleanupError.message : 'Could not clean up partial files.')
        }
      } else {
        await this.removeIncomingResume(transfer.transferId)
      }
      this.incoming.delete(transfer.transferId)
      this.progressRates.delete(transfer.transferId)
      try {
        this.sendControl(channel, {
          type: 'TRANSFER_CANCEL',
          transferId: transfer.transferId,
        })
      } catch {
        this.onError('Could not notify the sender that receiving failed.')
      }
      this.setStatus(transfer.transferId, 'error', message)
    }
    this.onError(message)
  }
}

const RESUME_CHECKPOINT_BYTES = 8 * 1024 * 1024

async function createDirectorySink(
  root: FileSystemDirectoryHandle,
  files: FileManifest[],
): Promise<ReceiveSink> {
  const writers = new Map<number, FileSystemWritableFileStream>()
  const locations = new Map<number, { directory: FileSystemDirectoryHandle; name: string }>()
  const positions = new Map(files.map((file) => [file.index, 0n]))
  const reservedPaths = new Set<string>()

  async function getFileLocation(
    file: FileManifest,
  ): Promise<{ directory: FileSystemDirectoryHandle; name: string }> {
    const parts = safeRelativePath(file.relativePath).split('/')
    let directory = root
    for (const part of parts.slice(0, -1)) {
      directory = await directory.getDirectoryHandle(part, { create: true })
    }
    const originalName = parts[parts.length - 1] || 'file'
    const dotIndex = originalName.lastIndexOf('.')
    const stem = dotIndex > 0 ? originalName.slice(0, dotIndex) : originalName
    const extension = dotIndex > 0 ? originalName.slice(dotIndex) : ''
    const prefix = parts.slice(0, -1).join('/')
    let suffix = 0

    while (true) {
      const name = suffix === 0 ? originalName : `${stem} (${suffix})${extension}`
      const path = `${prefix}/${name}`
      if (reservedPaths.has(path)) {
        suffix += 1
        continue
      }
      try {
        await directory.getFileHandle(name)
        suffix += 1
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
        reservedPaths.add(path)
        return { directory, name }
      }
    }
  }

  async function getWriter(file: FileManifest): Promise<FileSystemWritableFileStream> {
    let writer = writers.get(file.index)
    if (writer) return writer
    let location = locations.get(file.index)
    if (!location) {
      location = await getFileLocation(file)
      locations.set(file.index, location)
    }
    const handle = await location.directory.getFileHandle(location.name, { create: true })
    writer = await handle.createWritable({
      keepExistingData: (positions.get(file.index) ?? 0n) > 0n,
    })
    writers.set(file.index, writer)
    return writer
  }

  return {
    async write(file, chunk, offset) {
      if (offset !== (positions.get(file.index) ?? 0n)) {
        throw new Error('Received data does not match the saved transfer position.')
      }
      const writer = await getWriter(file)
      await writer.write({ type: 'write', position: Number(offset), data: chunk })
      positions.set(file.index, offset + BigInt(chunk.byteLength))
    },
    async finishFile(file) {
      const writer = writers.get(file.index) ?? await getWriter(file)
      await writer.close()
      writers.delete(file.index)
    },
    async finishBatch() {
      return null
    },
    async getOffsets() {
      return files.map((file) => positions.get(file.index) ?? 0n)
    },
    async pause() {
      for (const writer of writers.values()) await writer.close()
      writers.clear()
    },
    async cancel() {
      for (const writer of writers.values()) await writer.abort()
      writers.clear()
      for (const location of locations.values()) {
        await location.directory.removeEntry(location.name)
      }
    },
  }
}

function createDownloadSink(files: FileManifest[]): ReceiveSink {
  const chunks = new Map<number, ArrayBuffer[]>(files.map((file) => [file.index, []]))
  const positions = new Map(files.map((file) => [file.index, 0n]))

  return {
    async write(file, chunk, offset) {
      if (offset !== (positions.get(file.index) ?? 0n)) {
        throw new Error('Received data does not match the saved transfer position.')
      }
      chunks.get(file.index)?.push(chunk)
      positions.set(file.index, offset + BigInt(chunk.byteLength))
    },
    async finishFile() {},
    async finishBatch() {
      const downloads = files.map((file) => ({
        name: file.name,
        url: URL.createObjectURL(new Blob(chunks.get(file.index) ?? [], { type: file.mimeType })),
      }))
      chunks.clear()
      return downloads
    },
    async getOffsets() {
      return files.map((file) => positions.get(file.index) ?? 0n)
    },
    async pause() {},
    async cancel() {
      chunks.clear()
      positions.clear()
    },
  }
}

async function createResumableSink(
  transferId: string,
  files: FileManifest[],
  outputDirectory?: FileSystemDirectoryHandle,
): Promise<ReceiveSink> {
  const writers = new Map<number, FileSystemWritableFileStream>()
  const positions = new Map<number, bigint>()
  const committedPositions = new Map<number, bigint>()

  for (const file of files) {
    const offset = await getResumeOffset(transferId, file.index)
    if (offset > BigInt(file.size)) {
      throw new Error(`Saved progress for "${file.name}" exceeds its file size.`)
    }
    positions.set(file.index, offset)
    committedPositions.set(file.index, offset)
  }

  async function getWriter(file: FileManifest): Promise<FileSystemWritableFileStream> {
    let writer = writers.get(file.index)
    if (writer) return writer
    const handle = await getResumeFile(transferId, file.index, true)
    writer = await handle.createWritable({ keepExistingData: true })
    writers.set(file.index, writer)
    return writer
  }

  return {
    async write(file, chunk, offset) {
      const expectedOffset = positions.get(file.index) ?? 0n
      if (offset !== expectedOffset) {
        throw new Error('Received data does not match the saved transfer position.')
      }
      const writer = await getWriter(file)
      await writer.write({ type: 'write', position: Number(offset), data: chunk })
      const nextOffset = offset + BigInt(chunk.byteLength)
      positions.set(file.index, nextOffset)
      const committedOffset = committedPositions.get(file.index) ?? 0n
      if (nextOffset - committedOffset >= BigInt(RESUME_CHECKPOINT_BYTES)) {
        await writer.close()
        writers.delete(file.index)
        committedPositions.set(file.index, nextOffset)
      }
    },
    async finishFile(file) {
      const offset = positions.get(file.index) ?? 0n
      if (offset !== BigInt(file.size)) {
        throw new Error(`Received an incomplete file: "${file.name}".`)
      }
      let writer = writers.get(file.index)
      if (!writer) {
        const handle = await getResumeFile(transferId, file.index, true)
        writer = await handle.createWritable({ keepExistingData: true })
        writers.set(file.index, writer)
      }
      await writer.close()
      writers.delete(file.index)
      committedPositions.set(file.index, offset)
    },
    async getOffsets() {
      const offsets: bigint[] = []
      for (const file of files) {
        const position = writers.has(file.index)
          ? positions.get(file.index) ?? 0n
          : await getResumeOffset(transferId, file.index)
        positions.set(file.index, position)
        committedPositions.set(file.index, position)
        offsets.push(position)
      }
      return offsets
    },
    async finishBatch() {
      if (files.some((file) => (positions.get(file.index) ?? 0n) !== BigInt(file.size))) {
        throw new Error('Cannot finish a transfer with missing file data.')
      }
      if (outputDirectory) {
        const destination = await createDirectorySink(outputDirectory, files)
        try {
          for (const file of files) {
            const stagedHandle = await getResumeFile(transferId, file.index)
            const reader = (await stagedHandle.getFile()).stream().getReader()
            let offset = 0n
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                const payload = new ArrayBuffer(value.byteLength)
                new Uint8Array(payload).set(value)
                await destination.write(file, payload, offset)
                offset += BigInt(value.byteLength)
              }
            } finally {
              reader.releaseLock()
            }
            await destination.finishFile(file)
          }
          await destination.finishBatch()
        } catch (error) {
          await destination.cancel()
          throw error
        }
        return null
      }

      const downloads: TransferDownload[] = []
      for (const file of files) {
        const stagedHandle = await getResumeFile(transferId, file.index)
        const stagedFile = await stagedHandle.getFile()
        const blob = new Blob([stagedFile], { type: file.mimeType })
        downloads.push({
          name: file.name,
          url: URL.createObjectURL(blob),
        })
      }
      return downloads
    },
    async pause() {
      for (const [fileIndex, writer] of writers) {
        await writer.close()
        writers.delete(fileIndex)
        committedPositions.set(fileIndex, positions.get(fileIndex) ?? 0n)
      }
    },
    async cancel() {
      for (const writer of writers.values()) await writer.abort()
      writers.clear()
      await deleteResumeData(transferId)
    },
  }
}

