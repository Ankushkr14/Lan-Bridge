export const FRAME_HEADER_SIZE = 24;
export const FrameType = {
  DataChunk: 0x01,
  FileEOF: 0x02,
  BatchComplete: 0x03,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export function crc32(data: ArrayBuffer): number {
  let crc = 0xffffffff;
  const bytes = new Uint8Array(data);

  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeBinaryFrame(
  frameType: FrameTypeValue,
  fileIndex: number,
  byteOffset: bigint,
  payload: ArrayBuffer,
  flags = 0,
): ArrayBuffer {
  const frame = new ArrayBuffer(FRAME_HEADER_SIZE + payload.byteLength);
  const view = new DataView(frame);

  view.setUint16(0, 0x4c42, false);
  view.setUint8(2, frameType);
  view.setUint8(3, flags);
  view.setUint32(4, fileIndex, false);
  view.setBigUint64(8, byteOffset, false);
  view.setUint32(16, payload.byteLength, false);
  view.setUint32(20, crc32(payload), false);
  new Uint8Array(frame, FRAME_HEADER_SIZE).set(new Uint8Array(payload));

  return frame;
}

export interface DecodedFrame {
  magic: number;
  frameType: number;
  flags: number;
  fileIndex: number;
  byteOffset: bigint;
  payloadLength: number;
  checksum: number;
  payload: ArrayBuffer;
  valid: boolean;
}

export function decodeBinaryFrame(frame: ArrayBuffer): DecodedFrame | null {
  if (frame.byteLength < FRAME_HEADER_SIZE) return null;

  const view = new DataView(frame);
  const magic = view.getUint16(0, false);
  const frameType = view.getUint8(2);
  const flags = view.getUint8(3);
  const fileIndex = view.getUint32(4, false);
  const byteOffset = view.getBigUint64(8, false);
  const payloadLength = view.getUint32(16, false);
  const checksum = view.getUint32(20, false);

  if (magic !== 0x4c42 || FRAME_HEADER_SIZE + payloadLength !== frame.byteLength) {
    return null;
  }

  const payload = frame.slice(FRAME_HEADER_SIZE);
  return {
    magic,
    frameType,
    flags,
    fileIndex,
    byteOffset,
    payloadLength,
    checksum,
    payload,
    valid: crc32(payload) === checksum,
  };
}