/**
 * Minimal QR Code model 2 encoder (byte mode, EC level L, versions 1-10)
 * rendered as an SVG string. No dependencies: the config page needs a
 * scannable image for the WeCom `auth_url`, and the browser half must stay a
 * hand-written bundle with no modules to resolve.
 *
 * The algorithm is the standard ISO/IEC 18004 pipeline: bit stream, Reed-
 * Solomon blocks over GF(256), interleaving, function patterns, mask
 * selection, format/version bits, then zig-zag placement.
 */

const BLOCKS = [
  [],
  [[1, 26, 19]],
  [[1, 44, 34]],
  [[1, 70, 55]],
  [[1, 100, 80]],
  [[1, 134, 108]],
  [[2, 86, 68]],
  [[2, 98, 78]],
  [[2, 121, 97]],
  [[2, 146, 116]],
  [[2, 86, 68], [2, 87, 69]],
]

const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let index = 0, value = 1; index < 255; index += 1) {
  EXP[index] = value
  LOG[value] = index
  value <<= 1
  if (value & 0x100) value ^= 0x11d
}
for (let index = 255; index < 512; index += 1) EXP[index] = EXP[index - 255]

function mul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]
}

function generator(degree) {
  let result = [1]
  for (let step = 0; step < degree; step += 1) {
    const next = new Array(result.length + 1).fill(0)
    for (let index = 0; index < result.length; index += 1) {
      next[index] ^= result[index]
      next[index + 1] ^= mul(result[index], EXP[step])
    }
    result = next
  }
  return result
}

function remainder(data, gen) {
  const out = new Array(gen.length - 1).fill(0)
  for (const byte of data) {
    const factor = byte ^ out[0]
    out.shift()
    out.push(0)
    for (let index = 0; index < gen.length - 1; index += 1) out[index] ^= mul(gen[index + 1], factor)
  }
  return out
}

function appendBits(bits, value, length) {
  for (let index = length - 1; index >= 0; index -= 1) bits.push((value >>> index) & 1)
}

function capacity(version) {
  return BLOCKS[version].reduce((sum, [count, , data]) => sum + count * data, 0)
}

function codewords(text) {
  const bytes = Buffer.from(text, 'utf8')
  let version = 0
  for (let candidate = 1; candidate <= 10; candidate += 1) {
    const countBits = candidate <= 9 ? 8 : 16
    if (4 + countBits + 8 * bytes.length <= capacity(candidate) * 8) { version = candidate; break }
  }
  if (version === 0) throw new Error('auth_url too long for a version-10 QR code')
  const total = capacity(version) * 8
  const bits = []
  appendBits(bits, 0b0100, 4)
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) appendBits(bits, byte, 8)
  appendBits(bits, 0, Math.min(4, total - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  for (let pad = 0; bits.length < total; pad += 1) appendBits(bits, pad % 2 === 0 ? 0xec : 0x11, 8)
  const pool = []
  for (let index = 0; index < total; index += 8) {
    let byte = 0
    for (let bit = 0; bit < 8; bit += 1) byte = (byte << 1) | bits[index + bit]
    pool.push(byte)
  }
  const blocks = []
  let offset = 0
  for (const [count, blockTotal, dataCount] of BLOCKS[version]) {
    const gen = generator(blockTotal - dataCount)
    for (let index = 0; index < count; index += 1) {
      const data = pool.slice(offset, offset + dataCount)
      offset += dataCount
      blocks.push({ data, ec: remainder(data, gen) })
    }
  }
  const out = []
  const maxData = Math.max(...blocks.map((block) => block.data.length))
  for (let index = 0; index < maxData; index += 1) {
    for (const block of blocks) if (index < block.data.length) out.push(block.data[index])
  }
  const maxEc = Math.max(...blocks.map((block) => block.ec.length))
  for (let index = 0; index < maxEc; index += 1) {
    for (const block of blocks) if (index < block.ec.length) out.push(block.ec[index])
  }
  const stream = []
  for (const byte of out) appendBits(stream, byte, 8)
  return { version, stream }
}

function mask(maskId, row, col) {
  switch (maskId) {
    case 0: return (row + col) % 2 === 0 ? 1 : 0
    case 1: return row % 2 === 0 ? 1 : 0
    case 2: return col % 3 === 0 ? 1 : 0
    case 3: return (row + col) % 3 === 0 ? 1 : 0
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0 ? 1 : 0
    case 5: return (row * col) % 2 + (row * col) % 3 === 0 ? 1 : 0
    case 6: return ((row * col) % 2 + (row * col) % 3) % 2 === 0 ? 1 : 0
    default: return ((row + col) % 2 + (row * col) % 3) % 2 === 0 ? 1 : 0
  }
}

function buildMatrix(version) {
  const size = version * 4 + 17
  const cells = Array.from({ length: size }, () => new Array(size).fill(0))
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (row, col, dark) => {
    if (row < 0 || col < 0 || row >= size || col >= size) return
    cells[row][col] = dark ? 1 : 0
    fixed[row][col] = true
  }
  for (let index = 0; index < size; index += 1) {
    set(6, index, index % 2 === 0)
    set(index, 6, index % 2 === 0)
  }
  for (const [row, col] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy))
        set(row + dy, col + dx, distance !== 2 && distance !== 4)
      }
    }
  }
  const centres = ALIGN[version]
  const last = centres.length - 1
  for (let i = 0; i <= last; i += 1) {
    for (let j = 0; j <= last; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(centres[i] + dy, centres[j] + dx, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
  }
  // Reserve the format-bit areas; the chosen mask writes them later.
  for (let index = 0; index <= 8; index += 1) {
    set(index, 8, false)
    set(8, index, false)
  }
  for (let index = 0; index < 8; index += 1) {
    set(8, size - 1 - index, false)
    set(size - 7 + index, 8, false)
  }
  set(size - 8, 8, true)
  if (version >= 7) {
    let rest = version
    for (let index = 0; index < 12; index += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25)
    const bits = (version << 12) | rest
    for (let index = 0; index < 18; index += 1) {
      const dark = ((bits >>> index) & 1) === 1
      const a = size - 11 + (index % 3)
      const b = Math.floor(index / 3)
      set(b, a, dark)
      set(a, b, dark)
    }
  }
  return { size, cells, fixed, set }
}

function drawFormat(matrix, maskId) {
  const { size, set } = matrix
  const data = (1 << 3) | maskId
  let rest = data
  for (let index = 0; index < 10; index += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537)
  const bits = ((data << 10) | rest) ^ 0x5412
  const bit = (index) => ((bits >>> index) & 1) === 1
  for (let index = 0; index <= 5; index += 1) set(index, 8, bit(index))
  set(7, 8, bit(6))
  set(8, 8, bit(7))
  set(8, 7, bit(8))
  for (let index = 9; index < 15; index += 1) set(8, 14 - index, bit(index))
  for (let index = 0; index < 8; index += 1) set(8, size - 1 - index, bit(index))
  for (let index = 8; index < 15; index += 1) set(size - 15 + index, 8, bit(index))
  set(size - 8, 8, true)
}

function drawData(matrix, stream, maskId) {
  const { size, cells, fixed } = matrix
  let index = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const col = right - j
        const upward = ((right + 1) & 2) === 0
        const row = upward ? size - 1 - vert : vert
        if (fixed[row][col]) continue
        const bit = index < stream.length ? stream[index] : 0
        cells[row][col] = bit ^ mask(maskId, row, col)
        index += 1
      }
    }
  }
}

const FINDER = 0b10111010000
const FINDER_INVERSE = 0b01000101111
const WINDOW_MASK = 0b11111111111

function lineScore(cells, size, horizontal, index) {
  let score = 0
  let run = 0
  let previous = -1
  let window = 0
  for (let at = 0; at < size; at += 1) {
    const value = horizontal ? cells[index][at] : cells[at][index]
    if (value === previous) run += 1
    else { if (run >= 5) score += 3 + (run - 5); run = 1 }
    previous = value
    window = ((window << 1) | value) & WINDOW_MASK
    if (at >= 10 && (window === FINDER || window === FINDER_INVERSE)) score += 40
  }
  if (run >= 5) score += 3 + (run - 5)
  return score
}

function penalty(cells) {
  const size = cells.length
  let score = 0
  let dark = 0
  for (let row = 0; row < size; row += 1) {
    score += lineScore(cells, size, true, row)
    score += lineScore(cells, size, false, row)
    for (let col = 0; col < size; col += 1) {
      const value = cells[row][col]
      dark += value
      if (row + 1 < size && col + 1 < size && value === cells[row + 1][col]
        && value === cells[row][col + 1] && value === cells[row + 1][col + 1]) score += 3
    }
  }
  const ratio = dark / (size * size)
  return score + Math.floor(Math.abs(ratio * 100 - 50) / 5) * 10
}

function svg(cells, size) {
  const parts = []
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (cells[row][col] === 1) parts.push(`M${col + 4} ${row + 4}h1v1h-1z`)
    }
  }
  const side = size + 8
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="${side}" height="${side}" shape-rendering="crispEdges" role="img" aria-label="WeCom authorization QR code">`
    + `<rect width="${side}" height="${side}" fill="#fff"/>`
    + `<path d="${parts.join('')}" fill="#111"/></svg>`
}

/**
 * Encode text as a QR SVG.
 * @param text - the URL to encode (UTF-8 byte mode).
 * @returns SVG text, or null when the text cannot be encoded.
 */
export function qrSvg(text) {
  try {
    const { version, stream } = codewords(String(text))
    const matrix = buildMatrix(version)
    let best = null
    for (let maskId = 0; maskId < 8; maskId += 1) {
      drawFormat(matrix, maskId)
      drawData(matrix, stream, maskId)
      const score = penalty(matrix.cells)
      if (best === null || score < best.score) {
        best = { score, cells: matrix.cells.map((row) => row.slice()) }
      }
    }
    return svg(best.cells, matrix.size)
  } catch {
    return null
  }
}

export default qrSvg
