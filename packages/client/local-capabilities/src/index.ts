/**
 * `@magic/client` —— 客户端本地能力。
 *
 * 收拢剪贴板（读图 / 校验 / 写文本）、图片本地导出落盘、语音辅助；
 * 它只操作本机资源，不读写工作侧记录、配置或引擎实现。
 */
export { prepareClipboardImage, readClipboardImage, writeClipboardText } from './clipboard.ts'
export type { ClipboardImage } from './clipboard.ts'
export type { PreparedClipboardImage, SavedImage } from '@magic/contracts'
export { IMAGE_DIR, saveImageFile } from './image-file.ts'
export { startVoice, startVoiceHotkey } from './voice.ts'
