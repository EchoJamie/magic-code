import type { Command, SessionId, StoredInput } from '@magic/protocol'
import type { createModelSettings } from '../boards/capabilities/model-settings.ts'
import { mcpHint, mcpRows, mcpToolRows } from '../boards/capabilities/mcp.ts'
import { collaborationRow } from '../boards/conversation/work-graph.ts'
import type { createMemoryPicker } from '../boards/records/memory-picker.ts'
import type { createSessionPicker } from '../boards/records/session-picker.ts'
import type { createPrompt } from '../prompt.ts'
import { NONE, type ShellEffect } from '../shell-types.ts'
import { activeOverlayRoute, dispatchByOverlayRoute, isOverlayRoute } from '../store/overlaySlice.ts'
import {
  appendReceipt,
  closePicker,
  isTargetOffline,
  openPicker,
  picked,
  type PickerRow,
  type ShellView,
  type ToastState,
} from '../view.ts'
import type { createClusterController } from './cluster-controller.ts'
import type { createConfigController } from './config-controller.ts'
import type { createPathsSkillsController } from './paths-skills-controller.ts'
import type { createScheduleController } from './schedule-controller.ts'
import type { createSessionActionsController } from './session-actions-controller.ts'
import { compactLabel, compactNote } from './submission-controller.ts'
import type { createTargetController } from './target-controller.ts'
import type { createWorkPanelController } from './work-panel-controller.ts'

export type OverlayPickersDeps = {
  readonly isDisposed: () => boolean
  readonly isReady: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly evidencePaths?: readonly string[] | undefined
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly getMcpServer: () => string
  readonly setTurnOpen: (label: string) => void
  readonly taskAction: (value: string) => ShellEffect
  readonly submitDraft: (viaOption?: boolean) => ShellEffect
  readonly beginEditingPending: (input: {
    readonly ref: string
    readonly revision: number
    readonly purpose: ShellView['inputPurpose']
  }) => void
  readonly nameOfSession: (session: SessionId) => string
  readonly getModels: () => ReturnType<typeof createModelSettings>
  readonly getPrompt: () => ReturnType<typeof createPrompt>
  readonly getDirectory: () => ReturnType<typeof createSessionPicker>
  readonly getMemory: () => ReturnType<typeof createMemoryPicker>
  readonly getConfigCtl: () => ReturnType<typeof createConfigController>
  readonly getClusterCtl: () => ReturnType<typeof createClusterController>
  readonly getTargetCtl: () => ReturnType<typeof createTargetController>
  readonly getWorkPanel: () => ReturnType<typeof createWorkPanelController>
  readonly getPathsSkills: () => ReturnType<typeof createPathsSkillsController>
  readonly getScheduleCtl: () => ReturnType<typeof createScheduleController>
  readonly getSessionActions: () => ReturnType<typeof createSessionActionsController>
}

function inputStateText(state: StoredInput['state']): string {
  return {
    pending: '待带入',
    rejected: '未受理',
    executing: '执行中',
    consumed: '待请求带入',
    included: '已带入实际请求',
    withdrawn: '已撤回',
    failed: '受理失败',
  }[state]
}

/** 负责各业务浮层面板构建（MCP / Web / Compact / PendingInputs）与统一选择提交分发。 */
export function createOverlayPickers(deps: OverlayPickersDeps) {
  const evidenceLines = (): readonly string[] => {
    const view = deps.getView()
    if (view.targetContext?.origin.isRemote === true) {
      const location = view.targetContext.origin.dataLocation
      return [
        `证据 · 远端节点（${view.targetContext.origin.nodeName}）：日志位于远端数据目录${location ? `（${location}）` : ''}`,
      ]
    }
    return (deps.evidencePaths ?? []).map((path) => {
      const base = path.split('/').pop() ?? path
      const source = base.startsWith('manager') ? '引擎日志' : base.startsWith('executor') ? '执行器日志' : '日志'
      return `证据 · ${source}：${path}`
    })
  }

  const openPendingInputs = (): void => {
    const view = deps.getView()
    const focus = isOverlayRoute(view.dock, 'input-pending') ? picked(view)?.value : undefined
    const rows = view.pendingInputs.map((one) =>
      collaborationRow(
        one.ref,
        one.input.text,
        `${one.purpose === 'next' ? '下一件' : '当前补充'} · ${one.reason ?? inputStateText(one.state)}`,
      ),
    )
    deps.commit(
      openPicker(view, {
        source: 'input-pending',
        title: '输入受理记录',
        selected: Math.max(0, rows.findIndex((row) => row.value === focus)),
        rows,
        hint: 'Enter 查看详情 · Esc 返回',
      }),
    )
  }

  const showCompactions = (): void => {
    const view = deps.getView()
    const rows = view.compactions.filter((one) => one.session === view.sessionId)
    deps.commit(
      openPicker(view, {
        source: 'compact-status',
        title: '本会话压缩请求',
        selected: 0,
        rows: [
          ...rows.flatMap((one) => [
            {
              value: `query:${one.state.requestId}`,
              label: `${compactLabel(one.state.state)} · 查询结果`,
              meta: '',
              current: false,
              detail: [
                `目标 ${deps.nameOfSession(one.session)}`,
                `本次重点：${one.state.focus || '未指定'}`,
                one.state.reason ?? '',
                compactNote(one.state),
              ].filter(Boolean),
            },
            ...(['pending', 'running', 'unknown'].includes(one.state.state)
              ? [
                  {
                    value: `cancel:${one.state.requestId}`,
                    label: '取消本次压缩',
                    meta: '不停止其他工作',
                    current: false,
                  },
                ]
              : []),
          ]),
          { value: 'back', label: '返回', meta: '', current: false },
        ],
        hint: 'Enter 操作 · Esc 返回',
      }),
    )
  }

  const openMcpPicker = (who: string): void => {
    const view = deps.getView()
    const catalog = view.mcp
    if (catalog === null) return
    deps.commit(
      openPicker(view, {
        source: 'mcp',
        selected: 0,
        rows: who === '' ? mcpRows(catalog) : mcpToolRows(catalog, who),
        hint: mcpHint(catalog, who === '' ? undefined : who),
      }),
    )
  }

  const refreshMcpPicker = (): void => {
    const view = deps.getView()
    const catalog = view.mcp
    if (catalog === null || view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'mcp')) return
    const picker = view.dock.picker
    const who = deps.getMcpServer()
    if (who !== '' && !catalog.servers.some((one) => one.server === who)) {
      deps.commit(appendReceipt(closePicker(view), mcpHint(catalog, who)))
      return
    }
    const rows = who === '' ? mcpRows(catalog) : mcpToolRows(catalog, who)
    deps.commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...picker,
          rows,
          selected: Math.min(picker.selected, Math.max(0, rows.length - 1)),
          hint: mcpHint(catalog, who === '' ? undefined : who),
        },
      },
    })
  }

  const webRows = (view: ShellView): readonly PickerRow[] => {
    const current = view.web?.provider
    const rows: PickerRow[] = [
      {
        label: '未配置',
        meta: current === undefined ? '当前 · 两项网页工具都不可用' : '清除网页服务引用',
        current: current === undefined,
        value: '',
        oneLine: true,
      },
    ]
    for (const entry of view.models) {
      if (entry.vendor !== 'deepseek' || entry.baseURL !== undefined) continue
      rows.push({
        label: entry.name ?? entry.provider,
        meta: current === entry.provider ? `当前 · ${entry.provider}` : entry.provider,
        current: current === entry.provider,
        value: entry.provider,
        oneLine: true,
      })
    }
    return rows
  }

  const openWebPicker = (): void => {
    const view = deps.getView()
    deps.commit(
      openPicker(view, {
        source: 'web',
        title: '网页查询与搜索',
        selected: 0,
        rows: webRows(view),
        hint: 'Search 只用这条连接；Fetch 另需 Cantrip（在 /model 配置）',
      }),
    )
  }

  const refreshWebPicker = (): void => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'web')) return
    const rows = webRows(view)
    deps.commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...view.dock.picker,
          rows,
          selected: Math.min(view.dock.picker.selected, Math.max(0, rows.length - 1)),
        },
      },
    })
  }

  const submitOverlay = (viaOption?: boolean): ShellEffect => {
    const view = deps.getView()
    if (!deps.isReady()) {
      deps.commit({
        ...view,
        flash: '正在启动（装载 ＋ 恢复）——跑完就受理。草稿留着，回车再按一次即可。',
      })
      return NONE
    }
    if (view.archived && view.dock.kind === 'input') {
      deps.showToast('会话已归档，Ctrl+G 恢复', 'warn')
      return NONE
    }
    if (view.dock.kind === 'prompt') {
      deps.getPrompt().submit()
      return NONE
    }
    if (view.dock.kind === 'picker') {
      const picker = view.dock.picker
      const row = picked(view)
      if (row === undefined) return NONE

      const handled = dispatchByOverlayRoute<ShellEffect>(activeOverlayRoute(view.dock), {
        'compact-status': () => {
          if (row.value === 'back') deps.popLayer()
          else {
            const index = row.value.indexOf(':')
            const requestId = row.value.slice(index + 1)
            const target = view.compactions.find(
              (one) => one.session === view.sessionId && one.state.requestId === requestId,
            )
            if (target) {
              deps.send({
                type: row.value.startsWith('cancel:') ? 'compact.cancel' : 'compact.query',
                session: target.session,
                requestId,
              })
            }
          }
          return NONE
        },
        memory: () => {
          deps.getMemory().select(row.value)
          return NONE
        },
        background: () => {
          deps.getWorkPanel().submitPsRow(row)
          return NONE
        },
        'background-detail': () => {
          deps.getWorkPanel().submitPsRow(row)
          return NONE
        },
        'session-actions': () => deps.getSessionActions().selectActionRow(row.value),
        'input-purpose': () => {
          if (row.value === 'pending') {
            deps.send({
              type: 'input.manage',
              action: 'list',
              ...(view.inputMember === undefined ? {} : { member: view.inputMember }),
            })
            deps.enterLayer()
            openPendingInputs()
          } else {
            const purpose = row.value === 'next' ? 'next' : 'current'
            deps.popLayer()
            deps.commit({ ...deps.getView(), inputPurpose: purpose })
          }
          return NONE
        },
        'input-pending': () => {
          const input = view.pendingInputs.find((one) => one.ref === row.value)
          if (input === undefined) return NONE
          deps.enterLayer()
          const actionRows =
            input.state === 'pending'
              ? [
                  collaborationRow(`edit:${input.ref}`, '编辑未消费输入'),
                  collaborationRow(`withdraw:${input.ref}`, '撤回未消费输入'),
                  collaborationRow(`continue:${input.ref}`, '明确继续这条输入'),
                ]
              : input.state === 'failed'
                ? [
                    input.failedFrom === 'executing'
                      ? collaborationRow(`retry:${input.ref}`, '重新执行', '可能重复之前的副作用')
                      : collaborationRow(`retry:${input.ref}`, '重试', '副作用未发生，安全'),
                  ]
                : input.state === 'rejected'
                  ? [
                      input.rejectedKind === 'archived'
                        ? collaborationRow(`recover-retry:${input.ref}`, '恢复并重发', '先恢复会话，再重发这一条')
                        : collaborationRow(
                            `retry:${input.ref}`,
                            input.rejectedKind === 'closing' ? '稍后重发' : '重发',
                            '原稿逐字保留，无需复制粘贴',
                          ),
                    ]
                  : []
          deps.commit(
            openPicker(deps.getView(), {
              source: 'input-detail',
              title: input.purpose === 'current' ? '当前补充' : '下一件',
              selected: 0,
              detail: [
                `状态：${input.reason ?? inputStateText(input.state)}`,
                input.input.text,
                ...(input.state === 'failed' ? evidenceLines() : []),
              ],
              rows: [collaborationRow('back', '返回'), ...actionRows],
              hint: '↑↓ 选择 · Enter 执行 · Esc 返回',
            }),
          )
          return NONE
        },
        'input-detail': () => {
          if (row.value === 'back') {
            deps.popLayer()
            return NONE
          }
          const [action, ref] = row.value.split(':')
          const input = view.pendingInputs.find((one) => one.ref === ref)
          if (input === undefined) return NONE
          if (action === 'edit') {
            deps.beginEditingPending({ ref: input.ref, revision: input.revision, purpose: input.purpose })
            deps.commit({
              ...closePicker(deps.getView()),
              draft: input.input.text,
              caret: input.input.text.length,
              refs: (input.input.refs ?? []).map(({ at, ...one }) => ({
                ...one,
                start: at,
                end: at + one.marker.length,
              })),
            })
          } else if (action === 'withdraw' || action === 'continue' || action === 'retry') {
            deps.send({
              type: 'input.manage',
              action,
              ref: input.ref,
              revision: input.revision,
              ...(view.inputMember === undefined ? {} : { member: view.inputMember }),
            })
            deps.popLayer()
          } else if (action === 'recover-retry') {
            deps.send({ type: 'session.restore', session: view.sessionId ?? '' })
            deps.send({
              type: 'input.manage',
              action: 'retry',
              ref: input.ref,
              revision: input.revision,
              ...(view.inputMember === undefined ? {} : { member: view.inputMember }),
            })
            deps.popLayer()
          }
          return NONE
        },
        collaboration: () => {
          deps.getWorkPanel().submitPsRow(row)
          return NONE
        },
        'collaboration-board': () => {
          deps.getWorkPanel().submitPsRow(row)
          return NONE
        },
        'schedule-inbox': () => {
          deps.getScheduleCtl().submitRow(row)
          return NONE
        },
        'schedule-list': () => {
          deps.getScheduleCtl().submitRow(row)
          return NONE
        },
        'schedule-runs': () => {
          deps.getScheduleCtl().submitRow(row)
          return NONE
        },
        task: () => deps.taskAction(row.value),
        config: () => {
          deps.getConfigCtl().selectConfigRow(row.value)
          return NONE
        },
        'voice-config': () => {
          deps.getConfigCtl().selectVoiceRow(row, deps.getPrompt(), deps.popLayer)
          return NONE
        },
        statusline: () => {
          deps.getConfigCtl().toggleStatusLine(row.value)
          return NONE
        },
        session: () => {
          if (isTargetOffline(view)) {
            const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
            const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
            deps.showToast(`远端节点 ${nodeName} ${stateText}，无法打开远端会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
            return NONE
          }
          if (deps.getDirectory().archived) {
            deps.getSessionActions().showSessionHistory(row.value)
            return NONE
          }
          if (row.value === view.sessionId) {
            deps.showToast(`已切到 ${deps.nameOfSession(row.value)}`, 'info')
            return NONE
          }
          deps.setTurnOpen(row.label)
          deps.send({ type: 'session.open', session: row.value })
          deps.commit(closePicker(deps.getView()))
          return NONE
        },
        'paths-info': () => {
          deps.popLayer()
          return NONE
        },
        worktree: () => {
          const copying = deps.copyText?.(row.value) ?? Promise.reject(new Error('Clipboard unavailable'))
          void copying.then(
            () => {
              if (!deps.isDisposed()) deps.showToast(`Copied worktree path: ${row.value}`, 'ok')
            },
            (error) => {
              if (!deps.isDisposed()) deps.showToast(`Copy failed: ${String(error)}`, 'danger')
            },
          )
          return NONE
        },
        paths: () => {
          deps.getPathsSkills().pickPath()
          return NONE
        },
        skills: () => {
          const chosen = view.skills?.skills.find((one) => one.path === row.value)
          if (chosen === undefined) {
            deps.commit(closePicker(view))
            return NONE
          }
          deps.getPathsSkills().bindSkill(chosen, picker.anchor ?? { start: 0, end: 0 })
          return NONE
        },
        mcp: () => NONE,
        web: () => {
          deps.send({ type: 'web.configure', provider: row.value === '' ? null : row.value })
          return NONE
        },
        cluster: () => {
          deps.getClusterCtl().selectRow(row.value)
          return NONE
        },
        'cluster-peer': () => {
          deps.getClusterCtl().selectRow(row.value)
          return NONE
        },
        'target-node': () => {
          deps.getTargetCtl().selectRow(row.value)
          return NONE
        },
        'target-workspace': () => {
          deps.getTargetCtl().selectRow(row.value)
          return NONE
        },
      })
      if (handled !== undefined) return handled
      deps.getModels().select(row)
      return NONE
    }
    return deps.submitDraft(viaOption)
  }

  return {
    evidenceLines,
    openPendingInputs,
    showCompactions,
    openMcpPicker,
    refreshMcpPicker,
    openWebPicker,
    refreshWebPicker,
    submitOverlay,
  }
}
