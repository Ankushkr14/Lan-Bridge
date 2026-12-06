export type ControlMessage =
  | { type: "CLIPBOARD_TEXT"; text: string }
  | { type: "FILE_BATCH_OFFER"; transferId: string; senderDeviceId: string; files: FileManifest[] }
  | { type: "FILE_BATCH_ACCEPT"; transferId: string; offsets?: { fileIndex: number; offset: string }[] }
  | { type: "FILE_BATCH_PROGRESS"; transferId: string; bytesReceived: string }
  | { type: "FILE_BATCH_DECLINE"; transferId: string }
  | { type: "FILE_BATCH_START"; transferId: string }
  | { type: "FILE_BATCH_COMPLETE"; transferId: string }
  | { type: "TRANSFER_CANCEL"; transferId: string };

export interface FileManifest {
  index: number;
  name: string;
  relativePath: string;
  size: string;
  mimeType: string;
}