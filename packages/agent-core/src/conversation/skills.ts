import type { Skills } from '../ports.ts'
import { withSkillsCatalog } from './prompt/skills.ts'

export type SkillsDelivery = {
  readonly promptFor: (base: string, signal?: AbortSignal) => Promise<string>
}

export function createSkillsDelivery(skills: Skills): SkillsDelivery {
  return {
    promptFor: async (base: string, signal?: AbortSignal): Promise<string> =>
      withSkillsCatalog(base, await skills.discover(signal)),
  }
}
