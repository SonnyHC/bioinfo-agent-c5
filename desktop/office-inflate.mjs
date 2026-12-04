import { Inflate } from 'fflate';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

// Both Office readers check the bytes they actually decoded against the ZIP directory.
export function createZipDecoder({ method, size, crc }, consume) {
  if (method !== 0 && method !== 8) throw new Error('文档使用了不支持的 ZIP 压缩方法。');
  let written = 0;
  let checksum = 0xffffffff;
  function accept(bytes) {
    written += bytes.length;
    if (written > size) throw new Error('文档解压后超出记录大小。');
    for (const value of bytes) checksum = (checksum >>> 8) ^ crcTable[(checksum ^ value) & 255];
    if (bytes.length) consume(bytes);
  }
  const inflate = method === 8 ? new Inflate(accept) : null;
  return {
    push(bytes, final) {
      if (inflate) {
        if (!bytes.length && final) inflate.push(bytes, true);
        for (let offset = 0; offset < bytes.length; offset += 1024) {
          const end = Math.min(bytes.length, offset + 1024);
          inflate.push(bytes.subarray(offset, end), final && end === bytes.length);
        }
      } else accept(bytes);
      if (final && (written !== size || ((checksum ^ 0xffffffff) >>> 0) !== crc)) {
        throw new Error('文档压缩数据校验失败。');
      }
    },
  };
}
