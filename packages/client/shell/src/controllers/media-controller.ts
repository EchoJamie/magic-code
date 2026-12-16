import type { Command, KernelEvent, PreparedClipboardImage, SavedImage } from '@magic/contracts'
import { decodeBase64Strict, IMAGE_TOTAL_MAX_BYTES } from '@magic/contracts'
import { markerOf, replaceWith, type DraftRef } from '../components/inline.ts'
import { adoptImageNumbers, nextImageNumber } from '../store/composerSlice.ts'
import type { ShellView, ToastState, UserImage } from '../view.ts'

export type MediaControllerDeps = {
  readonly isDisposed: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly noteResult: (from: ShellView, text: string) => ShellView
  readonly withCompletion: (next: ShellView) => ShellView
  readonly caretAt: () => number
  readonly editAt: (draft: string, caret: number, refs?: readonly DraftRef[]) => void
  readonly pasteClipboardImage?: (() => Promise<PreparedClipboardImage>) | undefined
  readonly saveExportedImage?:
    | ((file: { readonly name: string; readonly mime: string; readonly bytes: Uint8Array }) => Promise<SavedImage>)
    | undefined
}

/** 管理剪贴板贴图、原图导出及草稿图片 `Image#N` 编号表。 */
export function createMediaController(deps: MediaControllerDeps) {
  let imageNames = new Map<string, number>()

  const imageNumberOf = (blob: string, refs: readonly DraftRef[]): number => nextImageNumber(imageNames, blob, refs)

  const adoptImageNames = (refs: readonly DraftRef[]): void => adoptImageNumbers(imageNames, refs)

  const resetImageNames = (): void => {
    imageNames = new Map()
  }

  const handleClipboardPaste = (): void => {
    const view = deps.getView()
    if (view.archived || view.dock.kind === 'picker') return
    if (deps.pasteClipboardImage === undefined) {
      deps.commit(deps.noteResult(view, '当前环境不支持本地剪贴板取图。'))
      return
    }
    void deps.pasteClipboardImage().then(
      (result) => {
        const latest = deps.getView()
        if (deps.isDisposed() || latest.archived) return
        if (latest.dock.kind === 'picker') {
          if (result.ok) {
            deps.showToast('剪贴板里那一张取到了，但这一栏开着没收——收起之后再按一次 ctrl+v。', 'info')
          }
          return
        }
        if (!result.ok) {
          deps.commit(deps.noteResult(latest, result.reason))
          return
        }
        const { image } = result
        let existingBytes = 0
        for (const ref of latest.refs) {
          if (ref.kind === 'image' && ref.data !== undefined) {
            existingBytes += decodeBase64Strict(ref.data)?.byteLength ?? 0
          }
        }
        if (existingBytes + image.bytes > IMAGE_TOTAL_MAX_BYTES) {
          deps.commit(
            deps.noteResult(
              latest,
              `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再贴。`,
            ),
          )
          return
        }
        const at = deps.caretAt()
        const next = replaceWith(
          latest.draft,
          latest.refs,
          { from: at, to: at },
          {
            kind: 'image',
            marker: markerOf({ kind: 'image', n: imageNumberOf(image.fingerprint, latest.refs) }),
            source: image.label,
            label: image.label,
            name: image.name,
            mime: image.mime,
            fingerprint: image.fingerprint,
            data: image.dataBase64,
          },
          at,
        )
        deps.editAt(next.draft, next.caret, next.refs)
      },
      (error) => {
        const latest = deps.getView()
        if (deps.isDisposed() || latest.archived) return
        deps.commit(deps.noteResult(latest, `剪贴板取图失败：${error instanceof Error ? error.message : String(error)}`))
      },
    )
  }

  const handleImageExported = async (
    data: Extract<KernelEvent, { kind: 'image.exported' }>['data'],
  ): Promise<void> => {
    if (data.data === undefined) return
    const view = deps.getView()
    if (deps.saveExportedImage === undefined) {
      deps.commit(deps.noteResult(view, '原图没能导出：当前客户端未配置本地保存能力'))
      return
    }
    const bytes = decodeBase64Strict(data.data)
    if (bytes === undefined) {
      deps.commit(deps.noteResult(view, '原图没能导出：返回的图片数据不是有效的 base64'))
      return
    }
    try {
      const saved = await deps.saveExportedImage({
        name: data.name ?? 'image',
        mime: data.mime ?? 'application/octet-stream',
        bytes,
      })
      if (deps.isDisposed()) return
      const latest = deps.getView()
      deps.commit(
        deps.noteResult(
          latest,
          saved.ok ? `原图已导出 → ${saved.path}` : `原图没能导出：${saved.reason}`,
        ),
      )
    } catch (error) {
      if (deps.isDisposed()) return
      deps.commit(
        deps.noteResult(deps.getView(), `原图没能导出：${error instanceof Error ? error.message : String(error)}`),
      )
    }
  }

  const attachMaterial = (material: UserImage): void => {
    const view = deps.getView()
    if (view.archived) return
    const at = Math.max(0, Math.min(view.caret, view.draft.length))
    deps.commit(
      deps.withCompletion({
        ...view,
        ...replaceWith(
          view.draft,
          view.refs,
          { from: at, to: at },
          {
            kind: 'image',
            marker: markerOf({ kind: 'image', n: imageNumberOf(material.blob, view.refs) }),
            name: material.name,
            mime: material.mime,
            blob: material.blob,
            label: material.label,
            source: material.source,
          },
          view.caret,
        ),
      }),
    )
  }

  const exportMaterial = (material: UserImage): void => {
    const view = deps.getView()
    deps.send({
      type: 'image.export',
      blob: material.blob,
      name: material.name,
      mime: material.mime,
      ...(view.sessionId === null ? {} : { session: view.sessionId }),
    })
  }

  return {
    imageNumberOf,
    adoptImageNames,
    resetImageNames,
    handleClipboardPaste,
    handleImageExported,
    attachMaterial,
    exportMaterial,
  }
}
