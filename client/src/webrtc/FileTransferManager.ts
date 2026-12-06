import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  FrameType,
  FRAME_HEADER_SIZE,
  type ControlMessage,
  type FileManifest,
} from '@lan-bridge/shared'
import { createRandomId } from '../utils/randomId'

export type TransferStatus =
  | 'waiting'
  | 'transferring'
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
  message?: string
  downloads?: TransferDownload[]
}

export interface TransferDownload {
  name: string
  url: string
}

interface IncomingTransfer {
  transferId: string
  peerId: string
  channel: RTCDataChannel
  files: FileManifest[]
  sink?: ReceiveSink
  accepting: boolean
  nextFileIndex: number
  offsets: Map<number, bigint>
}

interface OutgoingTransfer {
  peerId: string
  channel: RTCDataChannel
  files: File[]
  cancelled: boolean
  abortController: AbortController
}

interface ReceiveSink {
  write(file: FileManifest, chunk: ArrayBuffer, offset: bigint): Promise<void>
  finishFile(file: FileManifest): Promise<void>
  finishBatch(): Promise<TransferDownload[] | null>
  cancel(): Promise<void>
}

const CHUNK_LIMIT = 64 * 1024
const HIGH_WATER_MARK = 8 * 1024 * 1024
const LOW_WATER_MARK = 2 * 1024 * 1024
export const MEMORY_DOWNLOAD_LIMIT = 100 * 1024 * 1024
const CONTROL_MESSAGE_LIMIT = 48 * 1024
const MAX_FILE_COUNT = 1000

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

function makeTransferId(): string {
  return createRandomId()
}

export class FileTransferManager {
  private readonly channels = new Map<string, RTCDataChannel>()
  private readonly incoming = new Map<string, IncomingTransfer>()
  private readonly outgoing = new Map<string, OutgoingTransfer>()
  private readonly onTransfer: (transfer: TransferView) => void
  private readonly onIncomingOffer: (transfer: TransferView) => void
  private readonly onClipboardText: (peerId: string, text: string) => void
  private readonly onError: (message: string) => void
  private readonly views = new Map<string, TransferView>()
  private receiveQueue = Promise.resolve()

  constructor(
    onTransfer: (transfer: TransferView) => void,
    onIncomingOffer: (transfer: TransferView) => void,
    onClipboardText: (peerId: string, text: string) => void,
    onError: (message: string) => void,
  ) {
    this.onTransfer = onTransfer
    this.onIncomingOffer = onIncomingOffer
    this.onClipboardText = onClipboardText
    this.onError = onError
  }

  attachChannel(peerId: string, channel: RTCDataChannel): void {
    this.channels.set(peerId, channel)
    channel.addEventListener('message', (event) => {
      this.receiveQueue = this.receiveQueue
        .then(() => this.handleData(peerId, channel, event.data))
        .catch((error: unknown) => {
          void this.failIncoming(peerId, channel, error)
        })
    })
    channel.addEventListener('close', () => {
      if (this.channels.get(peerId) === channel) this.channels.delete(peerId)
    })
  }

  offerFiles(peerId: string, files: File[]): string {
    const channel = this.openChannel(peerId)
    if (files.length === 0) throw new Error('Choose at least one file.')
    if (files.length > MAX_FILE_COUNT) {
      throw new Error(`Choose ${MAX_FILE_COUNT} files or fewer per transfer.`)
    }
    if (Array.from(this.views.values()).some((view) =>
      view.peerId === peerId &&
      (view.status === 'waiting' || view.status === 'transferring'))) {
      throw new Error('Finish or cancel the current transfer before starting another.')
    }

    const filesManifest = sanitizedFiles(files)
    const transferId = makeTransferId()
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
      files: filesManifest,
    })).byteLength > CONTROL_MESSAGE_LIMIT) {
      throw new Error('This selection has too many long file names. Send it in smaller batches.')
    }

    this.outgoing.set(transferId, {
      peerId,
      channel,
      files,
      cancelled: false,
      abortController: new AbortController(),
    })
    this.update(view)
    try {
      this.sendControl(channel, { type: 'FILE_BATCH_OFFER', transferId, files: filesManifest })
    } catch (error) {
      this.outgoing.delete(transferId)
      this.setStatus(
        transferId,
        'error',
        error instanceof Error ? error.message : 'Could not offer these files.',
      )
      throw error
    }
    return transferId
  }

  async accept(transferId: string, mode: 'folder' | 'download'): Promise<void> {
    const transfer = this.incoming.get(transferId)
    if (!transfer) throw new Error('This transfer is no longer available.')
    if (transfer.accepting || transfer.sink) return
    const showDirectoryPicker = (window as Window & {
      showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>
    }).showDirectoryPicker
    if (mode === 'folder' && typeof showDirectoryPicker !== 'function') {
      throw new Error('Folder saving is not supported in this browser.')
    }
    const needsFolderSink =
      mode === 'folder' || totalSize(transfer.files) > MEMORY_DOWNLOAD_LIMIT
    if (needsFolderSink && typeof showDirectoryPicker !== 'function') {
      throw new Error(
        'Transfers above 100 MiB need folder saving. Open LAN Bridge over HTTPS in a browser that supports saving to a folder, or send smaller batches.',
      )
    }

    transfer.accepting = true
    let sink: ReceiveSink | undefined
    try {
      sink = needsFolderSink
        ? await createDirectorySink()
        : createDownloadSink(transfer.files)
      transfer.sink = sink
      const current = this.views.get(transferId)
      this.sendControl(transfer.channel, { type: 'FILE_BATCH_ACCEPT', transferId })
      if (current) this.update({ ...current, status: 'transferring' })
    } catch (error) {
      transfer.accepting = false
      transfer.sink = undefined
      if (sink) await sink.cancel()
      throw error
    }
  }

  decline(transferId: string): void {
    const transfer = this.incoming.get(transferId)
    if (!transfer) return
    try {
      this.sendControl(transfer.channel, { type: 'FILE_BATCH_DECLINE', transferId })
    } catch (error) {
      this.onError(error instanceof Error ? error.message : 'Could not decline the transfer.')
    }
    this.incoming.delete(transferId)
    this.setStatus(transferId, 'declined')
  }

  cancel(transferId: string): void {
    const incoming = this.incoming.get(transferId)
    const outgoing = this.outgoing.get(transferId)
    const peerId = incoming?.peerId ?? outgoing?.peerId
    const channel = incoming?.channel ?? outgoing?.channel
    if (!peerId || !channel) return

    if (outgoing) {
      outgoing.cancelled = true
      outgoing.abortController.abort()
    }
    if (incoming?.sink) {
      void incoming.sink.cancel().catch((error: unknown) => {
        this.onError(error instanceof Error ? error.message : 'Could not clean up cancelled files.')
      })
    }
    try {
      this.sendControl(channel, { type: 'TRANSFER_CANCEL', transferId })
    } catch (error) {
      this.onError(error instanceof Error ? error.message : 'Could not notify the sender.')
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
      .find((candidate) => candidate.peerId === peerId && candidate.sink)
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
      const current = this.views.get(transfer.transferId)
      if (current) {
        this.update({
          ...current,
          bytesTransferred: Math.min(
            current.totalBytes,
            current.bytesTransferred + frame.payloadLength,
          ),
        })
      }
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
    } else if (frame.frameType === FrameType.BatchComplete) {
      if (transfer.nextFileIndex !== transfer.files.length) {
        throw new Error('Transfer ended before every file was complete.')
      }
      const downloads = await transfer.sink.finishBatch()
      try {
        this.sendControl(channel, {
          type: 'FILE_BATCH_COMPLETE',
          transferId: transfer.transferId,
        })
      } catch {
        this.onError('Files were saved, but the sender did not receive completion confirmation.')
      }
      this.incoming.delete(transfer.transferId)
      const current = this.views.get(transfer.transferId)
      if (current) {
        this.update({
          ...current,
          status: 'complete',
          ...(downloads ? { downloads } : {}),
        })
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
        this.views.has(message.transferId) ||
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

      if (Array.from(this.incoming.values()).some((transfer) => transfer.peerId === peerId)) {
        this.sendControl(channel, { type: 'FILE_BATCH_DECLINE', transferId: message.transferId })
        return
      }

      const safeFiles = message.files.map((file) => ({
        ...file,
        relativePath: safeRelativePath(file.relativePath),
      }))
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
        channel,
        files: safeFiles,
        accepting: false,
        nextFileIndex: 0,
        offsets: new Map(),
      })
      this.update(view)
      this.onIncomingOffer(view)
      return
    }
    if (message.type === 'FILE_BATCH_ACCEPT') {
      const transfer = this.outgoing.get(message.transferId)
      if (!transfer || transfer.peerId !== peerId) return
      void this.sendFiles(message.transferId, transfer)
      return
    }
    if (message.type === 'FILE_BATCH_DECLINE') {
      this.outgoing.delete(message.transferId)
      this.setStatus(message.transferId, 'declined')
      return
    }
    if (message.type === 'FILE_BATCH_START') {
      this.setStatus(message.transferId, 'transferring')
      return
    }
    if (message.type === 'FILE_BATCH_COMPLETE') {
      this.outgoing.delete(message.transferId)
      this.setStatus(message.transferId, 'complete')
      return
    }
    if (message.type === 'TRANSFER_CANCEL') {
      const incoming = this.incoming.get(message.transferId)
      const outgoing = this.outgoing.get(message.transferId)
      if (incoming?.sink) await incoming.sink.cancel()
      if (outgoing) {
        outgoing.cancelled = true
        outgoing.abortController.abort()
      }
      this.incoming.delete(message.transferId)
      this.outgoing.delete(message.transferId)
      this.setStatus(message.transferId, 'cancelled')
    }
  }

  private async sendFiles(transferId: string, transfer: OutgoingTransfer): Promise<void> {
    const view = this.views.get(transferId)
    if (!view) return
    try {
      this.sendControl(transfer.channel, { type: 'FILE_BATCH_START', transferId })
      this.update({ ...view, status: 'transferring' })

      const chunkSize = Math.max(1024, CHUNK_LIMIT - FRAME_HEADER_SIZE)
      let bytesSent = 0
      for (let index = 0; index < transfer.files.length; index += 1) {
        const file = transfer.files[index]
        let offset = 0
        while (offset < file.size) {
          if (transfer.cancelled) return
          await this.waitForBuffer(transfer.channel, transfer.abortController.signal)
          const payload = await file.slice(offset, offset + chunkSize).arrayBuffer()
          const frame = encodeBinaryFrame(
            FrameType.DataChunk,
            index,
            BigInt(offset),
            payload,
          )
          transfer.channel.send(frame)
          offset += payload.byteLength
          bytesSent += payload.byteLength
          this.update({ ...view, status: 'transferring', bytesTransferred: bytesSent })
        }
        transfer.channel.send(encodeBinaryFrame(FrameType.FileEOF, index, BigInt(offset), new ArrayBuffer(0)))
      }
      transfer.channel.send(encodeBinaryFrame(FrameType.BatchComplete, 0, 0n, new ArrayBuffer(0)))
    } catch (error) {
      if (transfer.cancelled) return
      this.outgoing.delete(transferId)
      try {
        this.sendControl(transfer.channel, { type: 'TRANSFER_CANCEL', transferId })
      } catch {
        this.onError('Could not notify the receiver that sending failed.')
      }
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
      .find((candidate) => candidate.peerId === peerId)
    if (transfer) {
      if (transfer.sink) {
        try {
          await transfer.sink.cancel()
        } catch (cleanupError) {
          this.onError(cleanupError instanceof Error ? cleanupError.message : 'Could not clean up partial files.')
        }
      }
      this.incoming.delete(transfer.transferId)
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

async function createDirectorySink(): Promise<ReceiveSink> {
  const picker = (window as Window & {
    showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>
  }).showDirectoryPicker
  if (!picker) throw new Error('Folder saving is unavailable in this browser.')

  const root = await picker.call(window)
  const writers = new Map<number, FileSystemWritableFileStream>()
  const locations = new Map<number, { directory: FileSystemDirectoryHandle; name: string }>()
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
    const location = await getFileLocation(file)
    locations.set(file.index, location)
    const handle = await location.directory.getFileHandle(location.name, { create: true })
    writer = await handle.createWritable()
    writers.set(file.index, writer)
    return writer
  }

  return {
    async write(file, chunk, offset) {
      const writer = await getWriter(file)
      await writer.write({ type: 'write', position: Number(offset), data: chunk })
    },
    async finishFile(file) {
      await (await getWriter(file)).close()
      writers.delete(file.index)
    },
    async finishBatch() {
      return null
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
  const chunks = new Map<number, ArrayBuffer[]>(
    files.map((file) => [file.index, []]),
  )

  return {
    async write(file, chunk) {
      chunks.get(file.index)?.push(chunk)
    },
    async finishFile() {},
    async finishBatch() {
      const downloads = files.map((file) => {
        const blob = new Blob(chunks.get(file.index) ?? [], { type: file.mimeType })
        return { name: file.name, url: URL.createObjectURL(blob) }
      })
      chunks.clear()
      return downloads
    },
    async cancel() {
      chunks.clear()
    },
  }
}

