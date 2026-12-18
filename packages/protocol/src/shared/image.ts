/**
 * **光栅图校验与本地导出契约**——纯字节判据与共享形态（零运行时依赖）。
 *
 * 复用在客户端（剪贴板取图预检）与工作侧（`materials.ts` 按路径读图、`refs.ts` 消费 `data` base64）：
 * 按**字节魔数**认图、查结构底线、限单张 5 MiB / 总计 20 MiB，避免两端各立一套尺子。
 */

/** 单张图片上限（5 MiB）。 */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

/** 单条输入图片合计上限（20 MiB）。 */
export const IMAGE_TOTAL_MAX_BYTES = 20 * 1024 * 1024

/** 认得出来的一张图——MIME 是按字节定的那一种。 */
export type SniffedImage = {
  readonly mime: string
  /** 人读的格式名（写进拒绝理由用：「像是一张没传完的 PNG」）。 */
  readonly format: string
}

/** 结构底线那一关的结果——过了就是过了，没过要说得出是哪一种不过。 */
export type ImageIntact = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** 一张字节图校验的产物。 */
export type ValidatedImageBytes =
  | { readonly ok: true; readonly mime: string }
  | { readonly ok: false; readonly reason: string }

/** 客户端本地剪贴板取图产物（纯内存，不触碰工作侧会话与 blobs）。 */
export type PreparedClipboardImage =
  | {
      readonly ok: true
      readonly image: {
        readonly fingerprint: string
        readonly mime: string
        readonly name: '剪贴板'
        readonly label: '剪贴板'
        readonly bytes: number
        readonly dataBase64: string
      }
    }
  | { readonly ok: false; readonly reason: string }

/** 客户端本地导出原图写盘产物。 */
export type SavedImage =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string }

/**
 * 按魔数认图——认得出来返回它的 MIME，认不出返回 `undefined`。
 * 只认五种光栅图：PNG / JPEG / GIF / WEBP / BMP。
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: 'image/png', format: 'PNG' }
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', format: 'JPEG' }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    const version = bytes[4]
    if ((version === 0x37 || version === 0x39) && bytes[5] === 0x61) {
      return { mime: 'image/gif', format: 'GIF' }
    }
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50])) {
    return { mime: 'image/webp', format: 'WEBP' }
  }
  if (startsWith(bytes, [0x42, 0x4d])) return { mime: 'image/bmp', format: 'BMP' }

  return undefined
}

/**
 * 检查各格式规范强制的结构底线（不做完整解码）。
 */
export function checkImageIntact(bytes: Uint8Array, image: SniffedImage): ImageIntact {
  switch (image.mime) {
    case 'image/png':
      return endsWith(bytes, [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
        ? { ok: true }
        : truncated(image)
    case 'image/gif':
      return bytes[bytes.length - 1] === 0x3b ? { ok: true } : truncated(image)
    case 'image/webp':
      return readUint32LE(bytes, 4) === bytes.length - 8 ? { ok: true } : truncated(image)
    case 'image/bmp':
      return readUint32LE(bytes, 2) > bytes.length ? truncated(image) : { ok: true }
    default:
      for (let at = bytes.length - 2; at >= 0 && at >= bytes.length - 256; at -= 1) {
        if (bytes[at] === 0xff && bytes[at + 1] === 0xd9) return { ok: true }
      }
      return truncated(image)
  }
}

/** 仅用于拒收提示文案的扩展名判断，不参与认图。 */
export function looksLikeImageName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false

  return IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

/** 校验一份字节能否作为光栅图送达（魔数 + 5 MiB 上限 + 结构底线）。 */
export function validateImageBytes(bytes: Uint8Array, subject: string): ValidatedImageBytes {
  const image = sniffImage(bytes)
  if (image === undefined) {
    return { ok: false, reason: `${subject}认不出是张图（不是一个认得出来的图片格式）——换一张试试。` }
  }

  if (bytes.length > IMAGE_MAX_BYTES) {
    return {
      ok: false,
      reason:
        `${subject}有 ${megabytesOf(bytes.length)}，超过单张图片的上限 ` +
        `${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MiB——先压小一点再带（此刻一份都没送出去）。`,
    }
  }

  const intact = checkImageIntact(bytes, image)
  if (!intact.ok) {
    return {
      ok: false,
      reason: `${subject}${intact.reason}——这一份送不出完整的图，换一张或重新导出它（此刻一份都没送出去）。`,
    }
  }

  return { ok: true, mime: image.mime }
}

/** 严格解码非空 base64 串；非法字符或长度不对齐返回 `undefined`。 */
export function decodeBase64Strict(data: string): Uint8Array | undefined {
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    return undefined
  }
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'tif', 'tiff'])

function megabytesOf(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function truncated(image: SniffedImage): ImageIntact {
  return {
    ok: false,
    reason: `像是一张没传完的 ${image.format}（文件是半截的）`,
  }
}

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false

  return magic.every((byte, at) => bytes[at] === byte)
}

function endsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false

  const from = bytes.length - magic.length
  return magic.every((byte, at) => bytes[from + at] === byte)
}

function readUint32LE(bytes: Uint8Array, at: number): number {
  if (bytes.length < at + 4) return -1

  return (
    ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0
  )
}
