/**
 * **WorkNode**（锚定 §2.2 状态模型）——工作图的节点事实。
 *
 * - 节点两态：pass / working；不存在 failed。
 * - 边只有走过（上游 pass）/ 没走过（派生读，不单独建状态）。
 * - mode 不设字段（D1 已定）：类型语义由节点级工具清单承载。
 * - **重开不级联**：重开某节点不自动级联重开下游。
 * - attempts / maxRetries / blocked 三个字段已删（锚定 §10.7）。
 */
import type { DelegationId, SessionId } from '../shared/ids.ts'

export type WorkNodeState = 'working' | 'pass'

export type WorkNode = {
  readonly nodeId: string
  readonly collaborationId: string
  /** 任务描述——判决器判「差距」与协调者验收的依据。 */
  readonly scope: string
  /** **验收标准**（派发门票：无 expects 不允许实例化 worker）。 */
  readonly expects: string
  readonly state: WorkNodeState
  /** 上游 nodeId 列表——走过＝上游 pass（派生读，不落边状态）。 */
  readonly dependsOn: readonly string[]
  /** 实例化后的绑定信息（未实例化＝undefined；自动创建或协调者显式指定）。 */
  readonly assignee?: {
    readonly agentId: string
    readonly agentSession: SessionId
    /** 绑定产生的委派——认收联动（receive→pass）按它回查节点。 */
    readonly delegationId?: DelegationId | undefined
  } | undefined
  /** 建立时刻。 */
  readonly at: number
  /** pass 时刻（缺省＝未 pass）。 */
  readonly passedAt?: number | undefined
  /** **实例化最小规格**——节点级工具清单、缺省模型策略、阶段二可选机械验证命令清单（D6 方案 A）、节点声明读写路径。 */
  readonly instantiateSpec: {
    readonly tools: readonly string[]
    readonly model?: { readonly provider: string; readonly model: string } | undefined
    readonly verify?: readonly string[] | undefined
    readonly readPaths?: readonly string[] | undefined
    readonly writePaths?: readonly string[] | undefined
  }
}

export type WorkGraphIssueKind = 'missing-dependency' | 'cycle' | 'missing-expects' | 'path-conflict'

export type WorkGraphIssue = {
  readonly kind: WorkGraphIssueKind
  readonly nodes: readonly string[]
  readonly detail: string
  readonly path?: string | undefined
}

export type WorkGraphValidation = {
  readonly ok: boolean
  readonly issues: readonly WorkGraphIssue[]
}

function normalizeDeclaredPath(raw: string): string {
  let p = raw.replace(/\\/g, '/').trim()
  while (p.startsWith('./')) p = p.slice(2)
  while (p.endsWith('/') && p.length > 1) p = p.slice(0, -1)
  // 收敛常见尾部通配符到目录前缀（如 src/**、src/* → src），保持纯静态可判
  if (p.endsWith('/**')) p = p.slice(0, -3)
  else if (p.endsWith('/*')) p = p.slice(0, -2)
  else if (p.endsWith('*') && p.length > 1) p = p.slice(0, -1).replace(/\/$/, '')
  return p === '' ? '.' : p
}

function declaredPathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeDeclaredPath(aRaw)
  const b = normalizeDeclaredPath(bRaw)
  if (a === '.' || a === '*' || b === '.' || b === '*') return true
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)
}

/**
 * **工作图单一真源预检**——工具回执、轮末机械预检 Hook、开工确认闸与授权开闸共用同一份规则：
 * 1. 依赖引用完整；2. DAG 无环（含自环与多跳环）；3. 未 pass 节点须有非空 expects；
 * 4. 无传递依赖关系的并行节点之间不得存在写-写或读-写路径重叠（仅作检查与开轮提示，不拦工具层写）。
 */
export function validateWorkGraph(nodes: readonly WorkNode[]): WorkGraphValidation {
  const issues: WorkGraphIssue[] = []
  const byId = new Map(nodes.map(n => [n.nodeId, n] as const))

  for (const node of nodes) {
    if (node.state !== 'pass' && node.expects.trim() === '') {
      issues.push({
        kind: 'missing-expects',
        nodes: [node.nodeId],
        detail: `节点 ${node.nodeId} 缺少验收标准（expects），不允许实例化`,
      })
    }
    for (const dep of node.dependsOn) {
      if (dep === node.nodeId) {
        issues.push({ kind: 'cycle', nodes: [node.nodeId], detail: `节点 ${node.nodeId} 不能依赖自身` })
      } else if (!byId.has(dep)) {
        issues.push({
          kind: 'missing-dependency',
          nodes: [node.nodeId, dep],
          detail: `节点 ${node.nodeId} 依赖的 ${dep} 不存在`,
        })
      }
    }
  }

  // DFS 判多跳环
  const visit = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const seenCycle = new Set<string>()
  const dfs = (id: string): void => {
    const state = visit.get(id)
    if (state === 'done') return
    if (state === 'visiting') {
      const idx = stack.indexOf(id)
      const cycle = [...(idx >= 0 ? stack.slice(idx) : stack), id]
      const key = [...new Set(cycle)].sort().join(',')
      if (!seenCycle.has(key)) {
        seenCycle.add(key)
        issues.push({ kind: 'cycle', nodes: cycle, detail: `依赖存在环路：${cycle.join(' → ')}` })
      }
      return
    }
    visit.set(id, 'visiting')
    stack.push(id)
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        if (dep !== id && byId.has(dep)) dfs(dep)
      }
    }
    stack.pop()
    visit.set(id, 'done')
  }
  for (const node of nodes) dfs(node.nodeId)

  // 计算传递可达集，识别真正可并行的未 pass 节点对
  const ancestors = new Map<string, Set<string>>()
  const ancestorsOf = (id: string, guard = new Set<string>()): Set<string> => {
    const cached = ancestors.get(id)
    if (cached !== undefined) return cached
    const set = new Set<string>()
    if (guard.has(id)) return set
    guard.add(id)
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        if (!byId.has(dep) || dep === id) continue
        set.add(dep)
        for (const grand of ancestorsOf(dep, guard)) set.add(grand)
      }
    }
    ancestors.set(id, set)
    return set
  }

  const active = nodes.filter(n => n.state !== 'pass')
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!
      const b = active[j]!
      if (ancestorsOf(a.nodeId).has(b.nodeId) || ancestorsOf(b.nodeId).has(a.nodeId)) continue
      const aWrite = a.instantiateSpec.writePaths ?? []
      const bWrite = b.instantiateSpec.writePaths ?? []
      const aRead = a.instantiateSpec.readPaths ?? []
      const bRead = b.instantiateSpec.readPaths ?? []

      let recorded = false
      for (const aw of aWrite) {
        for (const bw of bWrite) {
          if (declaredPathsOverlap(aw, bw)) {
            issues.push({
              kind: 'path-conflict',
              nodes: [a.nodeId, b.nodeId],
              path: aw,
              detail: `并行节点 ${a.nodeId} 与 ${b.nodeId} 存在写-写路径重叠（${aw} ↔ ${bw}），请拆清写入路径或补充 dependsOn 串行先后`,
            })
            recorded = true
            break
          }
        }
        if (recorded) break
      }
      if (recorded) continue

      const checkReadWrite = (writer: WorkNode, writers: readonly string[], reader: WorkNode, readers: readonly string[]): boolean => {
        for (const w of writers) {
          for (const r of readers) {
            if (declaredPathsOverlap(w, r)) {
              issues.push({
                kind: 'path-conflict',
                nodes: [writer.nodeId, reader.nodeId],
                path: w,
                detail: `并行节点 ${writer.nodeId}（写 ${w}）与 ${reader.nodeId}（读 ${r}）存在读-写路径重叠，请拆清范围或补充 dependsOn`,
              })
              return true
            }
          }
        }
        return false
      }
      if (!checkReadWrite(a, aWrite, b, bRead)) checkReadWrite(b, bWrite, a, aRead)
    }
  }

  return { ok: issues.length === 0, issues }
}

/** **交付包**——上游 worker 交给下游的结构化回执（conclusion/artifacts 引用）。 */
export type DeliveryPack = {
  readonly nodeId: string
  readonly conclusion: string
  readonly artifacts: readonly string[]
  readonly unresolved?: readonly string[] | undefined
}

/** 阶段二交付核验重档（D6 方案 A）：验证命令机械执行回执。 */
export type VerificationCommandCheck = {
  readonly command: string
  readonly exitCode: number
  readonly output: string
}

/**
 * **交付核验记录**（T4 · 独立无上下文核验的输出）——deliver 后、协调者验收前，
 * 由不带双方聊天历史的独立核验器输出的客观差距清单。核验不翻 pass、不打回——
 * 决定在协调者。与 /goal 判决记录分开存储（表：work_verifications）。
 */
export type DeliveryVerification = {
  readonly nodeId: string
  readonly delegationId: DelegationId
  /** 核验时刻（epoch ms）。 */
  readonly at: number
  /** 满足项——交付包声称且证据可对照的部分。 */
  readonly satisfied: readonly string[]
  /** 缺项——expects 要求但交付包未见对应内容或 verify 命令未通过的部分。 */
  readonly missing: readonly string[]
  /** 存疑项——证据不足以判定的部分。 */
  readonly uncertain: readonly string[]
  /** 阶段二重档（D6 方案 A）：节点 verify 命令机械执行结果。 */
  readonly commandChecks?: readonly VerificationCommandCheck[] | undefined
  /** 本次核验模型调用用量（供节点成本归集）。 */
  readonly usage?: import('../ports.ts').ModelUsage | undefined
}
