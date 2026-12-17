import { Box, Text } from 'ink'
import type { BoardMessage, BoardTask, CollaborationMemberView } from '@magic/contracts'
import { sanitizeForDisplay } from '@magic/contracts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Badge, type BadgeTone } from '../primitives/Badge.tsx'

export type TaskStageBucket = {
  readonly stage: number
  readonly tasks: readonly BoardTask[]
  readonly doneCount: number
}

export type LinkedTasks = {
  readonly upstream: ReadonlySet<string>
  readonly downstream: ReadonlySet<string>
}

export function groupTasksByStage(tasks: readonly BoardTask[]): readonly TaskStageBucket[] {
  if (tasks.length === 0) return []
  const byId = new Map(tasks.map((task) => [task.id, task] as const))
  const depthCache = new Map<string, number>()

  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 1
    visiting.add(id)
    const task = byId.get(id)
    if (task === undefined || task.dependsOn.length === 0) {
      depthCache.set(id, 1)
      return 1
    }
    let maxDep = 0
    for (const dep of task.dependsOn) {
      if (!byId.has(dep) || dep === id) continue
      maxDep = Math.max(maxDep, depthOf(dep, visiting))
    }
    const depth = maxDep + 1
    depthCache.set(id, depth)
    return depth
  }

  const buckets = new Map<number, BoardTask[]>()
  for (const task of tasks) {
    const stage = depthOf(task.id)
    const bucket = buckets.get(stage)
    if (bucket === undefined) buckets.set(stage, [task])
    else bucket.push(task)
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stage, stageTasks]) => ({
      stage,
      tasks: stageTasks,
      doneCount: stageTasks.filter((t) => t.status === 'done').length,
    }))
}

export function linkedTasksOf(
  tasks: readonly BoardTask[],
  selectedTaskId: string | null | undefined,
): LinkedTasks {
  const upstream = new Set<string>()
  const downstream = new Set<string>()
  if (selectedTaskId === null || selectedTaskId === undefined) {
    return { upstream, downstream }
  }

  const byId = new Map(tasks.map((task) => [task.id, task] as const))
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      const list = children.get(dep)
      if (list === undefined) children.set(dep, [task.id])
      else list.push(task.id)
    }
  }

  const walkUp = (id: string): void => {
    const task = byId.get(id)
    if (task === undefined) return
    for (const dep of task.dependsOn) {
      if (dep === id || !byId.has(dep) || upstream.has(dep)) continue
      upstream.add(dep)
      walkUp(dep)
    }
  }

  const walkDown = (id: string): void => {
    for (const child of children.get(id) ?? []) {
      if (child === id || downstream.has(child)) continue
      downstream.add(child)
      walkDown(child)
    }
  }

  walkUp(selectedTaskId)
  walkDown(selectedTaskId)

  return { upstream, downstream }
}

export type WorkGraphViewProps = {
  readonly tasks: readonly BoardTask[]
  readonly mode: 'live' | 'confirm'
  readonly selectedTaskId?: string | null | undefined
  readonly members?: readonly CollaborationMemberView[] | undefined
  readonly messages?: readonly BoardMessage[] | undefined
  readonly columns?: number | undefined
}

export function WorkGraphView({
  tasks,
  mode,
  selectedTaskId,
  members = [],
  messages = [],
}: WorkGraphViewProps) {
  const theme = useTheme()

  const workers = members.filter((m) => m.member.name !== 'coordinator')
  const recentMessages = mode === 'live' ? messages.slice(-4) : []

  if (tasks.length === 0 && workers.length === 0 && recentMessages.length === 0) {
    return (
      <Box paddingX={1}>
        <Text color={theme.text.muted}>No active swarm tasks or messages</Text>
      </Box>
    )
  }

  const stages = groupTasksByStage(tasks)
  const doneIds = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id))
  const { upstream, downstream } = linkedTasksOf(tasks, selectedTaskId)
  const selectedTask = selectedTaskId != null ? tasks.find((t) => t.id === selectedTaskId) : undefined

  const unlocksOf = (id: string): readonly string[] =>
    tasks.filter((t) => t.dependsOn.includes(id)).map((t) => t.id)

  const taskStatusOf = (task: BoardTask): { readonly mark: string; readonly tone: BadgeTone } => {
    if (task.status === 'done') return { mark: SYMBOLS.ok, tone: 'ok' }
    if (task.status === 'in_progress') return { mark: SYMBOLS.dot, tone: 'brand' }
    const waitingUpstream = task.dependsOn.some((dep) => !doneIds.has(dep))
    if (waitingUpstream) return { mark: SYMBOLS.idle, tone: 'neutral' }
    return { mark: SYMBOLS.attention, tone: 'warn' }
  }

  const workerTone = (m: CollaborationMemberView): BadgeTone => {
    if (m.member.lastError !== undefined) return 'danger'
    if (m.member.state === 'working') return 'brand'
    if (m.member.state === 'waiting') return 'warn'
    return 'neutral'
  }

  return (
    <Box flexDirection="column" gap={1} paddingX={1}>
      {mode === 'live' && workers.length > 0 ? (
        <Box flexDirection="column">
          <Text color={theme.text.muted}>{`Roster (${workers.length})`}</Text>
          {workers.map((one) => {
            const m = one.member
            const tags = [
              m.role,
              m.readonly ? 'ro' : undefined,
              m.workspaceMode === 'worktree' ? 'worktree' : undefined,
              m.model?.choice,
              m.taskId !== undefined ? `task:${m.taskId}` : undefined,
            ].filter(Boolean).join(' · ')
            return (
              <Box key={m.sessionId} flexDirection="row" justifyContent="space-between">
                <Box flexDirection="row" gap={1} flexGrow={1}>
                  <Badge label={`@${m.name}`} tone={workerTone(one)} padded={false} />
                  <Text color={m.lastError !== undefined ? theme.semantic.danger : theme.text.secondary} wrap="truncate-end">
                    {m.lastError !== undefined ? `${m.state}: ${sanitizeForDisplay(m.lastError)}` : m.state}
                  </Text>
                </Box>
                {tags !== '' ? (
                  <Text color={theme.text.muted}>{tags}</Text>
                ) : null}
              </Box>
            )
          })}
        </Box>
      ) : null}

      {tasks.length > 0 ? (
        <>
          <Box flexDirection="row" gap={1} flexWrap="wrap">
            {stages.map((stage, index) => {
              const allDone = stage.doneCount === stage.tasks.length && stage.tasks.length > 0
              const stageTone: BadgeTone = mode === 'live'
                ? allDone ? 'ok' : stage.doneCount > 0 ? 'brand' : 'neutral'
                : 'neutral'
              const stageLabel = mode === 'live'
                ? `Stage ${stage.stage} ${stage.doneCount}/${stage.tasks.length}`
                : `Stage ${stage.stage} (${stage.tasks.length})`
              return (
                <Box key={stage.stage} flexDirection="row" gap={1}>
                  <Badge label={stageLabel} tone={stageTone} />
                  {index < stages.length - 1 ? (
                    <Text color={theme.text.subtle}>{SYMBOLS.stageSep}</Text>
                  ) : null}
                </Box>
              )
            })}
          </Box>

          <Box flexDirection="column">
            {stages.map((stage) => (
              <Box key={stage.stage} flexDirection="column">
                <Text color={theme.text.muted}>{`Stage ${stage.stage}`}</Text>
                {stage.tasks.map((task) => {
                  const selected = task.id === selectedTaskId
                  const isUpstream = upstream.has(task.id)
                  const isDownstream = downstream.has(task.id)
                  const rowBg = selected && !theme.selectedInverse ? theme.surface.selected : undefined
                  const rowInverse = selected && theme.selectedInverse
                  const { mark, tone } = taskStatusOf(task)

                  return (
                    <Box
                      key={task.id}
                      flexDirection="row"
                      justifyContent="space-between"
                      backgroundColor={rowBg}
                    >
                      <Box flexDirection="row" gap={1} flexGrow={1}>
                        <Box width={2} flexShrink={0}>
                          <Text
                            color={selected ? theme.accent.brand : theme.text.subtle}
                            bold={selected}
                            inverse={rowInverse}
                          >
                            {selected ? SYMBOLS.cursor : ' '}
                          </Text>
                        </Box>
                        <Badge label={`${mark} ${task.id}`} tone={tone} bold={selected} padded={false} />
                        <Text
                          color={selected ? theme.text.primary : theme.text.secondary}
                          bold={selected}
                          inverse={rowInverse}
                          backgroundColor={rowBg}
                          wrap="truncate-end"
                        >
                          {task.title}
                        </Text>
                        {task.dependsOn.length === 0 ? (
                          <Badge label="root" tone="neutral" padded={false} />
                        ) : (
                          <Box flexDirection="row" gap={1} flexShrink={0}>
                            <Text color={theme.text.subtle}>{SYMBOLS.arrowLeft}</Text>
                            {task.dependsOn.map((depId) => {
                              const depDone = doneIds.has(depId)
                              const depTone: BadgeTone = depDone ? 'ok' : isUpstream ? 'brand' : 'neutral'
                              return (
                                <Badge key={depId} label={depId} tone={depTone} padded={false} />
                              )
                            })}
                          </Box>
                        )}
                        {isUpstream ? (
                          <Text color={theme.semantic.ok}>{`${SYMBOLS.arrowUp} upstream`}</Text>
                        ) : null}
                        {isDownstream ? (
                          <Text color={theme.accent.purple}>{`${SYMBOLS.arrowDown} downstream`}</Text>
                        ) : null}
                      </Box>

                      <Box flexDirection="row" gap={2} flexShrink={0}>
                        <Text
                          color={selected ? theme.text.secondary : theme.text.muted}
                          inverse={rowInverse}
                          backgroundColor={rowBg}
                        >
                          {task.owner !== undefined ? `@${task.owner}` : task.status}
                        </Text>
                      </Box>
                    </Box>
                  )
                })}
              </Box>
            ))}
          </Box>

          {selectedTask !== undefined ? (
            <Box flexDirection="column">
              <Box flexDirection="row" gap={3}>
                <Text color={theme.text.primary} bold>{`${selectedTask.id} ${selectedTask.title}`}</Text>
                <Text color={theme.text.muted}>
                  {`depends: ${selectedTask.dependsOn.length > 0 ? selectedTask.dependsOn.join(', ') : 'none'}`}
                </Text>
                <Text color={theme.text.muted}>
                  {`unlocks: ${unlocksOf(selectedTask.id).length > 0 ? unlocksOf(selectedTask.id).join(', ') : 'none'}`}
                </Text>
              </Box>
              {selectedTask.note !== undefined ? (
                <Text color={theme.text.secondary}>{`note: ${selectedTask.note}`}</Text>
              ) : null}
            </Box>
          ) : null}
        </>
      ) : null}

      {recentMessages.length > 0 ? (
        <Box flexDirection="column">
          <Text color={theme.text.muted}>{`Board (${messages.length})`}</Text>
          {recentMessages.map((msg) => {
            const single = sanitizeForDisplay(msg.content).replace(/\s+/g, ' ').trim()
            const clipped = single.length > 84 ? `${single.slice(0, 84)}…` : single
            return (
              <Text key={`bm:${msg.seq}`} color={theme.text.secondary} wrap="truncate-end">
                {`#${msg.seq} @${msg.sender}: ${clipped}`}
              </Text>
            )
          })}
        </Box>
      ) : null}
    </Box>
  )
}
