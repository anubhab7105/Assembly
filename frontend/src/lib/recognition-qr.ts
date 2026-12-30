const VERSION = 8;
const SIZE = VERSION * 4 + 17;
const DATA_CODEWORDS = 194;
const BLOCK_COUNT = 2;
const DATA_PER_BLOCK = 97;
const ECC_PER_BLOCK = 24;

function gfMultiply(left: number, right: number): number {
  let result = 0;
  for (let bit = 0; bit < 8; bit += 1) {
    if ((right & 1) !== 0) result ^= left;
    const highBit = left & 0x80;
    left = (left << 1) & 0xff;
    if (highBit !== 0) left ^= 0x1d;
    right >>>= 1;
  }
  return result;
}

function reedSolomonDivisor(degree: number): number[] {
  const result = Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 2);
  }
  return result;
}

function reedSolomonRemainder(data: number[], divisor: number[]): number[] {
  const result = Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result[0];
    for (let i = 0; i < result.length - 1; i += 1) result[i] = result[i + 1];
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i += 1) {
      result[i] ^= gfMultiply(divisor[i], factor);
    }
  }
  return result;
}

function encodeData(text: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(text));
  if (bytes.length > 192) {
    throw new Error("The verification link is too long to encode in this badge.");
  }

  const bits: boolean[] = [];
  const appendBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push(((value >>> i) & 1) !== 0);
  };

  // Byte mode, with an 8-bit character count for QR versions 1–9.
  appendBits(0b0100, 4);
  appendBits(bytes.length, 8);
  for (const byte of bytes) appendBits(byte, 8);

  const capacity = DATA_CODEWORDS * 8;
  for (let i = 0; i < Math.min(4, capacity - bits.length); i += 1) bits.push(false);
  while (bits.length % 8 !== 0) bits.push(false);

  const result: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j += 1) value = (value << 1) | (bits[i + j] ? 1 : 0);
    result.push(value);
  }

  let pad = 0xec;
  while (result.length < DATA_CODEWORDS) {
    result.push(pad);
    pad = pad === 0xec ? 0x11 : 0xec;
  }
  return result;
}

function makeCodewords(text: string): number[] {
  const data = encodeData(text);
  const divisor = reedSolomonDivisor(ECC_PER_BLOCK);
  const blocks = Array.from({ length: BLOCK_COUNT }, (_, index) =>
    data.slice(index * DATA_PER_BLOCK, (index + 1) * DATA_PER_BLOCK),
  );
  const ecc = blocks.map((block) => reedSolomonRemainder(block, divisor));
  const result: number[] = [];

  for (let i = 0; i < DATA_PER_BLOCK; i += 1) {
    for (const block of blocks) result.push(block[i]);
  }
  for (let i = 0; i < ECC_PER_BLOCK; i += 1) {
    for (const block of ecc) result.push(block[i]);
  }
  return result;
}

/**
 * Creates a self-contained QR matrix (version 8, error correction level L).
 * No remote image service or runtime dependency is required.
 */
export function createRecognitionQrMatrix(text: string): boolean[][] {
  const codewords = makeCodewords(text);
  const modules: (boolean | null)[][] = Array.from(
    { length: SIZE },
    () => Array<boolean | null>(SIZE).fill(null),
  );
  const functionModules = Array.from({ length: SIZE }, () =>
    Array<boolean>(SIZE).fill(false),
  );

  const setFunction = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    modules[y][x] = dark;
    functionModules[y][x] = true;
  };

  const drawFinder = (left: number, top: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const x = left + dx;
        const y = top + dy;
        const inside = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const distance = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        setFunction(x, y, inside && distance !== 2);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(SIZE - 7, 0);
  drawFinder(0, SIZE - 7);

  // Timing patterns. Alignment patterns drawn next take precedence where they overlap.
  for (let i = 8; i < SIZE - 8; i += 1) {
    setFunction(i, 6, i % 2 === 0);
    setFunction(6, i, i % 2 === 0);
  }

  const alignmentCenters = [6, 24, 42];
  for (let row = 0; row < alignmentCenters.length; row += 1) {
    for (let column = 0; column < alignmentCenters.length; column += 1) {
      if (
        (row === 0 && column === 0) ||
        (row === 0 && column === alignmentCenters.length - 1) ||
        (row === alignmentCenters.length - 1 && column === 0)
      ) {
        continue;
      }
      const centerX = alignmentCenters[column];
      const centerY = alignmentCenters[row];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const distance = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(centerX + dx, centerY + dy, distance === 2 || distance === 0);
        }
      }
    }
  }

  // Version information for versions 7 and above.
  let versionRemainder = VERSION;
  for (let i = 0; i < 12; i += 1) {
    versionRemainder =
      (versionRemainder << 1) ^
      (((versionRemainder >>> 11) & 1) !== 0 ? 0x1f25 : 0);
  }
  const versionBits = (VERSION << 12) | versionRemainder;
  for (let i = 0; i < 18; i += 1) {
    const bit = ((versionBits >>> i) & 1) !== 0;
    const a = SIZE - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunction(a, b, bit);
    setFunction(b, a, bit);
  }

  const drawFormatBits = (mask: number) => {
    // Error-correction level L is encoded as 01 in the format information.
    const data = (0b01 << 3) | mask;
    let remainder = data;
    for (let i = 0; i < 10; i += 1) {
      remainder =
        (remainder << 1) ^ (((remainder >>> 9) & 1) !== 0 ? 0x537 : 0);
    }
    const bits = ((data << 10) | remainder) ^ 0x5412;
    const bitAt = (index: number) => ((bits >>> index) & 1) !== 0;

    for (let i = 0; i <= 5; i += 1) setFunction(8, i, bitAt(i));
    setFunction(8, 7, bitAt(6));
    setFunction(8, 8, bitAt(7));
    setFunction(7, 8, bitAt(8));
    for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, bitAt(i));

    for (let i = 0; i < 8; i += 1) setFunction(SIZE - 1 - i, 8, bitAt(i));
    for (let i = 8; i < 15; i += 1) setFunction(8, SIZE - 15 + i, bitAt(i));
    setFunction(8, SIZE - 8, true);
  };

  // Reserve format-information cells before placing data.
  drawFormatBits(0);

  let bitIndex = 0;
  let upward = true;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1; // Skip the vertical timing column.
    for (let vertical = 0; vertical < SIZE; vertical += 1) {
      const y = upward ? SIZE - 1 - vertical : vertical;
      for (let offset = 0; offset < 2; offset += 1) {
        const x = right - offset;
        if (functionModules[y][x]) continue;
        const dark =
          bitIndex < codewords.length * 8 &&
          ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
        modules[y][x] = dark;
        bitIndex += 1;
      }
    }
    upward = !upward;
  }

  // Mask pattern 0 is valid for QR codes and keeps the encoder deliberately small.
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (!functionModules[y][x] && (x + y) % 2 === 0) {
        modules[y][x] = !modules[y][x];
      }
    }
  }
  drawFormatBits(0);

  return modules.map((row) => row.map((module) => module === true));
}

export function drawRecognitionQr(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  boxSize: number,
): void {
  const matrix = createRecognitionQrMatrix(text);
  const quietZone = 4;
  const totalModules = matrix.length + quietZone * 2;
  const moduleSize = Math.max(1, Math.floor(boxSize / totalModules));
  const renderedSize = totalModules * moduleSize;
  const originX = x + Math.floor((boxSize - renderedSize) / 2);
  const originY = y + Math.floor((boxSize - renderedSize) / 2);

  context.fillStyle = "#ffffff";
  context.fillRect(x, y, boxSize, boxSize);
  context.fillStyle = "#08111d";
  for (let row = 0; row < matrix.length; row += 1) {
    for (let column = 0; column < matrix.length; column += 1) {
      if (matrix[row][column]) {
        context.fillRect(
          originX + (column + quietZone) * moduleSize,
          originY + (row + quietZone) * moduleSize,
          moduleSize,
          moduleSize,
        );
      }
    }
  }
}
