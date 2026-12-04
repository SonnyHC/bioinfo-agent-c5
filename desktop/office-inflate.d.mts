export function createZipDecoder(entry: { method: number; size: number; crc: number }, consume: (bytes: Uint8Array) => void): {
  push(bytes: Uint8Array, final: boolean): void;
};
