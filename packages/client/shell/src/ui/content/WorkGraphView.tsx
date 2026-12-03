import { Box, Text } from 'ink'
import type { CollaborationMemberView, CollaborationUsage, WorkNode } from '@magic/contracts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Badge, type BadgeTone } from '../primitives/Badge.tsx'

export type WorkGraphStage = {
  readonly stage: number
  readonly nodes: readonly WorkNode[]
  readonly passed: number
}

export type LinkedNodes = {
  readonly upstream: ReadonlySet<string>
  readonly downstream: ReadonlySet<string>
}

/**
 * Group DAG nodes into topological stages (Stage 1 = roots, Stage k = 1 + max upstream stage).
 * Guarded against cycles so malformed graphs still render deterministically.
 */
export function groupNodesByStage(nodes: readonly WorkNode[]): readonly WorkGraphStage[] {
  if (nodes.length === 0) return []

  const byId = new Map(nodes.map((node) => [node.nodeId, node] as const))
  const depthCache = new Map<string, number>()

  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 1

    const node = byId.get(id)
    if (node === undefined) return 1

    visiting.add(id)
    let maxParent = 0
    for (const dep of node.dependsOn) {
      if (dep === id || !byId.has(dep)) continue
      maxParent = Math.max(maxParent, depthOf(dep, visiting))
    }
    visiting.delete(id)

    const depth = maxParent + 1
    depthCache.set(id, depth)
    return depth
  }

  const buckets = new Map<number, WorkNode[]>()
  for (const node of nodes) {
    const stage = depthOf(node.nodeId)
    const bucket = buckets.get(stage)
    if (bucket === undefined) {
      buckets.set(stage, [node])
    } else {
      bucket.push(node)
    }
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stage, stageNodes]) => ({
      stage,
      nodes: stageNodes,
      passed: stageNodes.filter((n) => n.state === 'pass').length,
    }))
}

/**
 * Compute transitive upstream & downstream sets for `selectedNodeId` so hovering/selecting
 * highlights dependencies without ASCII connector lines.
 */
export function linkedNodesOf(
  nodes: readonly WorkNode[],
  selectedNodeId: string | null | undefined,
): LinkedNodes {
  const upstream = new Set<string>()
  const downstream = new Set<string>()
  if (selectedNodeId === null || selectedNodeId === undefined) {
    return { upstream, downstream }
  }

  const byId = new Map(nodes.map((node) => [node.nodeId, node] as const))
  const children = new Map<string, string[]>()
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      const list = children.get(dep)
      if (list === undefined) children.set(dep, [node.nodeId])
      else list.push(node.nodeId)
    }
  }

  const walkUp = (id: string): void => {
    const node = byId.get(id)
    if (node === undefined) return
    for (const dep of node.dependsOn) {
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

  walkUp(selectedNodeId)
  walkDown(selectedNodeId)

  return { upstream, downstream }
}

function formatUsageCompact(usage: CollaborationUsage | undefined): string | undefined {
  if (usage === undefined || usage.reportedCalls === 0) return undefined
  const total = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
  if (!Number.isFinite(total) || total <= 0) return undefined
  return total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(total)
}

function confirmSpecSummary(node: WorkNode): string {
  const tools = node.instantiateSpec.tools
  const verify = node.instantiateSpec.verify ?? []
  const hasWrite = (node.instantiateSpec.writePaths?.length ?? 0) > 0 ||
    tools.some((tool) => /edit|write|patch|bash|exec|shell/i.test(tool))
  const hasVerify = verify.length > 0 || tools.some((tool) => /test|verify/i.test(tool))

  if (!hasWrite && !hasVerify) return 'read-only'
  if (hasWrite && hasVerify) return 'edit+test'
  if (hasWrite) return 'edit'
  return tools.slice(0, 2).join('+') || 'read-only'
}

export type WorkGraphViewProps = {
  readonly nodes: readonly WorkNode[]
  readonly mode: 'live' | 'confirm'
  readonly selectedNodeId?: string | null | undefined
  readonly members?: readonly CollaborationMemberView[] | undefined
  readonly nodeUsage?: Readonly<Record<string, CollaborationUsage>> | undefined
  readonly authorized?: boolean | undefined
  readonly columns?: number | undefined
}

/**
 * Shared borderless DAG component (Section 5.6b `/ps` & Section 5.6d DAG approval card):
 * Stage pipeline pills + dependency pills (`[root]`, `← [N1] [N2]`) + `↑ upstream` / `↓ downstream`
 * focus linkage + mode-switched right metadata + selected node footer.
 */
export function WorkGraphView({
  nodes,
  mode,
  selectedNodeId,
  members = [],
  nodeUsage,
  authorized = false,
}: WorkGraphViewProps) {
  const theme = useTheme()

  if (nodes.length === 0) {
    return (
      <Box paddingX={1}>
        <Text color={theme.text.muted}>No WorkGraph nodes</Text>
      </Box>
    )
  }

  const stages = groupNodesByStage(nodes)
  const byId = new Map(nodes.map((node) => [node.nodeId, node] as const))
  const passedIds = new Set(nodes.filter((n) => n.state === 'pass').map((n) => n.nodeId))
  const memberByAgent = new Map(members.map((m) => [m.agent.agentId, m] as const))

  const activeNodeId = selectedNodeId !== undefined && selectedNodeId !== null && byId.has(selectedNodeId)
    ? selectedNodeId
    : nodes[0]?.nodeId
  const selectedNode = activeNodeId !== undefined ? byId.get(activeNodeId) : undefined
  const { upstream, downstream } = linkedNodesOf(nodes, activeNodeId)

  const nodeStatusOf = (node: WorkNode): { readonly mark: string; readonly tone: BadgeTone } => {
    if (node.state === 'pass') return { mark: SYMBOLS.ok, tone: 'ok' }
    const waitingUpstream = node.dependsOn.some((dep) => !passedIds.has(dep))
    if (waitingUpstream) return { mark: SYMBOLS.idle, tone: 'neutral' }
    if (mode === 'live' && node.assignee === undefined && !authorized) {
      return { mark: SYMBOLS.attention, tone: 'warn' }
    }
    if (mode === 'live') {
      const assigneeMember = node.assignee !== undefined ? memberByAgent.get(node.assignee.agentId) : undefined
      if (assigneeMember !== undefined && assigneeMember.pendingDecisions > 0) {
        return { mark: SYMBOLS.attention, tone: 'warn' }
      }
      if (node.assignee !== undefined) return { mark: SYMBOLS.dot, tone: 'brand' }
      return { mark: SYMBOLS.attention, tone: 'warn' }
    }
    return { mark: SYMBOLS.dot, tone: 'brand' }
  }

  const unlocksOf = (nodeId: string): readonly string[] =>
    nodes.filter((candidate) => candidate.dependsOn.includes(nodeId)).map((candidate) => candidate.nodeId)

  return (
    <Box flexDirection="column" gap={1} paddingX={1}>
      {/* Top Stage pipeline pills */}
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        {stages.map((stage, idx) => {
          const allPassed = stage.passed === stage.nodes.length
          const stageLabel = mode === 'live'
            ? `Stage ${stage.stage} ${stage.passed}/${stage.nodes.length}`
            : `Stage ${stage.stage} ${stage.nodes.length} nodes`
          const stageTone: BadgeTone = mode === 'live'
            ? (allPassed ? 'ok' : stage.stage === 1 ? 'brand' : 'neutral')
            : (stage.stage === 1 ? 'brand' : 'neutral')

          return (
            <Box key={stage.stage} flexDirection="row" gap={1}>
              <Badge label={stageLabel} tone={stageTone} />
              {idx < stages.length - 1 ? (
                <Text color={theme.text.subtle}>{SYMBOLS.stageSep}</Text>
              ) : null}
            </Box>
          )
        })}
      </Box>

      {/* Stage groups & node rows */}
      <Box flexDirection="column">
        {stages.map((stage) => (
          <Box key={stage.stage} flexDirection="column">
            <Text color={theme.text.muted}>{`Stage ${stage.stage}`}</Text>
            {stage.nodes.map((node) => {
              const selected = node.nodeId === activeNodeId
              const isUpstream = upstream.has(node.nodeId)
              const isDownstream = downstream.has(node.nodeId)
              const { mark, tone } = nodeStatusOf(node)
              const rowBg = selected && !theme.selectedInverse ? theme.surface.selected : undefined
              const rowInverse = selected && theme.selectedInverse

              const member = node.assignee !== undefined ? memberByAgent.get(node.assignee.agentId) : undefined
              const usageStr = mode === 'live' ? formatUsageCompact(nodeUsage?.[node.nodeId]) : undefined
              const rightLabel = mode === 'live'
                ? (member?.agent.name ?? (node.assignee !== undefined ? node.assignee.agentId : 'auto-spawn'))
                : confirmSpecSummary(node)

              return (
                <Box
                  key={node.nodeId}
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
                    <Badge label={`${mark} ${node.nodeId}`} tone={tone} bold={selected} padded={false} />
                    <Text
                      color={selected ? theme.text.primary : theme.text.secondary}
                      bold={selected}
                      inverse={rowInverse}
                      backgroundColor={rowBg}
                      wrap="truncate-end"
                    >
                      {node.scope}
                    </Text>
                    {node.dependsOn.length === 0 ? (
                      <Badge label="root" tone="neutral" padded={false} />
                    ) : (
                      <Box flexDirection="row" gap={1} flexShrink={0}>
                        <Text color={theme.text.subtle}>{SYMBOLS.arrowLeft}</Text>
                        {node.dependsOn.map((depId) => {
                          const depPassed = passedIds.has(depId)
                          const depTone: BadgeTone = depPassed ? 'ok' : isUpstream ? 'brand' : 'neutral'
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
                      {rightLabel}
                    </Text>
                    {usageStr !== undefined ? (
                      <Text
                        color={theme.text.muted}
                        inverse={rowInverse}
                        backgroundColor={rowBg}
                      >
                        {usageStr}
                      </Text>
                    ) : null}
                  </Box>
                </Box>
              )
            })}
          </Box>
        ))}
      </Box>

      {/* Selected node inspection footer */}
      {selectedNode !== undefined ? (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={3}>
            <Text color={theme.text.primary} bold>{`${selectedNode.nodeId} ${selectedNode.scope}`}</Text>
            <Text color={theme.text.muted}>
              {`depends: ${selectedNode.dependsOn.length > 0 ? selectedNode.dependsOn.join(', ') : 'none'}`}
            </Text>
            <Text color={theme.text.muted}>
              {`unlocks: ${unlocksOf(selectedNode.nodeId).length > 0 ? unlocksOf(selectedNode.nodeId).join(', ') : 'none'}`}
            </Text>
          </Box>
          <Text color={theme.text.secondary}>{`expects: ${selectedNode.expects}`}</Text>
        </Box>
      ) : null}
    </Box>
  )
}
