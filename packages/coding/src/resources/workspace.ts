import {
  assertIdentity,
  assertTarget,
  identityOf,
  inspectTarget,
  isInside,
  resolveTarget,
  sameIdentity,
} from '@magic/agent-core'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { WorkspaceService } from '../ports.ts'

export {
  assertIdentity,
  assertTarget,
  identityOf,
  inspectTarget,
  isInside,
  resolveTarget,
  sameIdentity,
}

export type WorkspaceOptions = {
  readonly roots: readonly string[]
}

type Root = {
  readonly real: string
  readonly declared: string
}

function normalizeRoot(raw: string, index: number): Root {
  const at = `第 ${index + 1} 条`
  if (!isAbsolute(raw)) {
    throw new Error(
      `工作区根须是绝对路径（${at}：${raw}）——相对路径不成立：` +
        `根是机器锚定的本机绝对路径。`,
    )
  }
  const declared = resolvePath(raw)
  let real: string
  try {
    real = realpathSync(declared)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`工作区根不存在或不可达（${at}：${raw}）——${reason}`)
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`工作区根不是目录（${at}：${raw}）——工作区是路径的联合作用域，不是文件。`)
  }
  return { real, declared }
}

export function createWorkspaceService(options: WorkspaceOptions): WorkspaceService {
  if (options.roots.length === 0) {
    throw new Error('工作区根列表为空——工作区须至少包含一条绝对路径根。')
  }

  const roots = options.roots.map((raw, index) => normalizeRoot(raw, index))
  const seen = new Map<string, number>()
  roots.forEach((root, index) => {
    const first = seen.get(root.real)
    if (first !== undefined) {
      throw new Error(
        `工作区根重复（第 ${index + 1} 条与第 ${first + 1} 条是同一条：${root.real}）——` +
          `重复的根不构成更大的作用域。`,
      )
    }
    seen.set(root.real, index)
  })

  const view: readonly string[] = roots.map((root) => root.real)
  const declared: readonly string[] = roots.map((root) => root.declared)
  const defaultRoot = view[0] as string

  return {
    roots: () => view,
    declaredRoots: () => declared,
    defaultRoot: () => defaultRoot,
    resolve(path) {
      const absolute = resolveTarget(resolvePath(defaultRoot, path))
      const hit = roots.find((root) => isInside(absolute, root.real))
      return { ...inspectTarget(absolute), ...(hit === undefined ? {} : { root: hit.real }) }
    },
  }
}
