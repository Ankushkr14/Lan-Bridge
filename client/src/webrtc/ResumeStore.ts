import type { FileManifest } from '@lan-bridge/shared'

export interface IncomingResumeRecord {
  transferId: string
  senderDeviceId: string
  files: FileManifest[]
  savedAt: number
  saveToFolder: boolean
}

export interface OutgoingResumeRecord {
  transferId: string
  peerDeviceId: string
  files: FileManifest[]
  sourceSignature: string
  savedAt: number
}

const DATABASE_NAME = 'lan-bridge-resume'
const DATABASE_VERSION = 1
const INCOMING_STORE = 'incoming'
const OUTGOING_STORE = 'outgoing'
const STORAGE_DIRECTORY_PREFIX = 'lan-bridge-transfer-'

let databasePromise: Promise<IDBDatabase> | undefined
let persistenceRequest: Promise<boolean> | undefined

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.addEventListener('upgradeneeded', () => {
      const database = request.result
      if (!database.objectStoreNames.contains(INCOMING_STORE)) {
        database.createObjectStore(INCOMING_STORE, { keyPath: 'transferId' })
      }
      if (!database.objectStoreNames.contains(OUTGOING_STORE)) {
        database.createObjectStore(OUTGOING_STORE, { keyPath: 'transferId' })
      }
    })
    request.addEventListener('success', () => resolve(request.result), { once: true })
    request.addEventListener('error', () => reject(request.error ?? new Error('Could not open resume storage.')), { once: true })
    request.addEventListener('blocked', () => reject(new Error('Resume storage is blocked by another tab.')), { once: true })
  })
  const cachedOpening = opening.catch((error: unknown) => {
    databasePromise = undefined
    throw error
  })
  databasePromise = cachedOpening

  return cachedOpening
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', () => resolve(), { once: true })
    transaction.addEventListener(
      'abort',
      () => reject(transaction.error ?? new Error('Resume storage transaction failed.')),
      { once: true },
    )
    transaction.addEventListener(
      'error',
      () => reject(transaction.error ?? new Error('Resume storage transaction failed.')),
      { once: true },
    )
  })
}

function listRecords<T>(storeName: string): Promise<T[]> {
  return openDatabase().then((database) => {
    const transaction = database.transaction(storeName, 'readonly')
    const done = transactionComplete(transaction)
    const request = transaction.objectStore(storeName).getAll() as IDBRequest<T[]>
    const result = new Promise<T[]>((resolve, reject) => {
      request.addEventListener('success', () => resolve(request.result), { once: true })
      request.addEventListener('error', () => reject(request.error ?? new Error('Could not read resume storage.')), { once: true })
    })
    return Promise.all([result, done]).then(([records]) => records)
  })
}

function saveRecord<T>(storeName: string, record: T): Promise<void> {
  return openDatabase().then((database) => {
    const transaction = database.transaction(storeName, 'readwrite')
    const done = transactionComplete(transaction)
    transaction.objectStore(storeName).put(record)
    return done
  })
}

function deleteRecord(storeName: string, transferId: string): Promise<void> {
  return openDatabase().then((database) => {
    const transaction = database.transaction(storeName, 'readwrite')
    const done = transactionComplete(transaction)
    transaction.objectStore(storeName).delete(transferId)
    return done
  })
}

export function listIncomingResumes(): Promise<IncomingResumeRecord[]> {
  return listRecords<IncomingResumeRecord>(INCOMING_STORE)
}

export function listOutgoingResumes(): Promise<OutgoingResumeRecord[]> {
  return listRecords<OutgoingResumeRecord>(OUTGOING_STORE)
}

export function saveIncomingResume(record: IncomingResumeRecord): Promise<void> {
  return saveRecord(INCOMING_STORE, record)
}

export function saveOutgoingResume(record: OutgoingResumeRecord): Promise<void> {
  return saveRecord(OUTGOING_STORE, record)
}

export function deleteIncomingResume(transferId: string): Promise<void> {
  return deleteRecord(INCOMING_STORE, transferId)
}

export function deleteOutgoingResume(transferId: string): Promise<void> {
  return deleteRecord(OUTGOING_STORE, transferId)
}

function storageDirectoryName(transferId: string): string {
  const safeId = transferId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `${STORAGE_DIRECTORY_PREFIX}${safeId}`
}

function getStorageManager(): Partial<StorageManager> | undefined {
  return navigator.storage as Partial<StorageManager> | undefined
}

export function supportsPersistentStorage(): boolean {
  return typeof getStorageManager()?.getDirectory === 'function'
}

async function getStorageRoot(): Promise<FileSystemDirectoryHandle> {
  const storage = getStorageManager()
  if (typeof storage?.getDirectory !== 'function') {
    throw new Error('This browser does not support persistent transfer storage.')
  }
  if (typeof storage.persist === 'function' && !persistenceRequest) {
    persistenceRequest = storage.persist()
  }
  if (persistenceRequest) await persistenceRequest
  return storage.getDirectory()
}

export async function getResumeDirectory(
  transferId: string,
  create = false,
): Promise<FileSystemDirectoryHandle> {
  const root = await getStorageRoot()
  return root.getDirectoryHandle(storageDirectoryName(transferId), { create })
}

export async function getResumeFile(
  transferId: string,
  fileIndex: number,
  create = false,
): Promise<FileSystemFileHandle> {
  const directory = await getResumeDirectory(transferId, create)
  return directory.getFileHandle(`file-${fileIndex}`, { create })
}

export async function getResumeOffset(transferId: string, fileIndex: number): Promise<bigint> {
  try {
    const file = await getResumeFile(transferId, fileIndex)
    return BigInt((await file.getFile()).size)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return 0n
    throw error
  }
}

export async function deleteResumeData(transferId: string): Promise<void> {
  const root = await getStorageRoot()
  try {
    await root.removeEntry(storageDirectoryName(transferId), { recursive: true })
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
  }
}
