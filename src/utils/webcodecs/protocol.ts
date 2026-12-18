export const HEADER_BYTES = 20;
export const MAX_MSG_BYTES = 16 * 1024;
export const MAX_PAYLOAD_BYTES = 16364; // MAX_MSG_BYTES - HEADER_BYTES
export const FLAG_KEYFRAME = 0x01;

export interface ParsedAv1Packet {
  frameId: number;
  chunkIdx: number;
  totalChunks: number;
  timestampUs: number;
  flags: number;
  epoch: number;
  isKeyFrame: boolean;
  payload: Uint8Array;
}

export type CtrlMessage =
  | {
      type: 'viewer-caps';
      av1HwDecode: boolean;
      maxWidth: number;
      maxHeight: number;
      maxFps: number;
    }
  | {
      type: 'av1-config';
      epoch: number;
      codec: string;
      width: number;
      height: number;
      description?: string;
    }
  | {
      type: 'request-keyframe';
      reason?: string;
    }
  | {
      type: 'receiver-stats';
      lossEvents: number;
      decodedFps: number;
      droppedFrames: number;
      queueSize: number;
      lastGoodFrameId: number;
    };

export function isNewerFrame(a: number, b: number): boolean {
  return ((a - b) | 0) > 0;
}

export function chunkEncodedFrame(
  data: Uint8Array,
  frameId: number,
  timestampUs: number,
  isKeyFrame: boolean,
  epoch: number,
): Uint8Array[] {
  const totalChunks = Math.max(1, Math.ceil(data.byteLength / MAX_PAYLOAD_BYTES));
  const flags = isKeyFrame ? FLAG_KEYFRAME : 0;
  const packets: Uint8Array[] = [];

  for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
    const start = chunkIdx * MAX_PAYLOAD_BYTES;
    const end = Math.min(data.byteLength, start + MAX_PAYLOAD_BYTES);
    const slice = data.subarray(start, end);

    const packet = new Uint8Array(HEADER_BYTES + slice.byteLength);
    const view = new DataView(packet.buffer);
    view.setUint32(0, frameId >>> 0, true);
    view.setUint16(4, chunkIdx, true);
    view.setUint16(6, totalChunks, true);
    view.setFloat64(8, timestampUs, true);
    view.setUint8(16, flags);
    view.setUint8(17, epoch & 0xff);
    view.setUint16(18, 0, true);
    packet.set(slice, HEADER_BYTES);

    packets.push(packet);
  }

  return packets;
}

export function parsePacket(buffer: ArrayBuffer | Uint8Array): ParsedAv1Packet | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < HEADER_BYTES) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frameId = view.getUint32(0, true);
  const chunkIdx = view.getUint16(4, true);
  const totalChunks = view.getUint16(6, true);
  const timestampUs = view.getFloat64(8, true);
  const flags = view.getUint8(16);
  const epoch = view.getUint8(17);

  if (totalChunks === 0 || chunkIdx >= totalChunks) return null;

  return {
    frameId,
    chunkIdx,
    totalChunks,
    timestampUs,
    flags,
    epoch,
    isKeyFrame: (flags & FLAG_KEYFRAME) !== 0,
    payload: bytes.subarray(HEADER_BYTES),
  };
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
