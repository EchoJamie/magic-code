import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readGitContext } from '../../src/resources/worktree/git-read.ts'

function withTempDir(run: (root: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'magic-git-read-'))
  const real = realpathSync(dir)
  try {
    run(real)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('readGitContext · 纯 fs Git 只读探测', () => {
  test('1. 单仓主工作树：根与深层子目录均可解析分支与 commonDir', () => {
    withTempDir((root) => {
      const repo = join(root, 'magic-code')
      const sub = join(repo, 'packages', 'runtime')
      mkdirSync(join(repo, '.git'), { recursive: true })
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/worktree\n')

      const fromRoot = readGitContext(repo)
      expect(fromRoot).toEqual({
        root: repo,
        worktreeRoot: repo,
        commonDir: join(repo, '.git'),
        repoName: 'magic-code',
        branch: 'feat/worktree',
        isWorktree: false,
        isSubmodule: false,
      })

      const fromSub = readGitContext(sub)
      expect(fromSub).toEqual({
        root: sub,
        worktreeRoot: repo,
        commonDir: join(repo, '.git'),
        repoName: 'magic-code',
        branch: 'feat/worktree',
        isWorktree: false,
        isSubmodule: false,
      })
    })
  })

  test('2. linked worktree：.git 文件且 <gitDir>/commondir 存在 → isWorktree=true, isSubmodule=false', () => {
    withTempDir((root) => {
      const mainRepo = join(root, 'magic-code')
      const mainGit = join(mainRepo, '.git')
      const wtGitDir = join(mainGit, 'worktrees', 'hotfix')
      const wtRoot = join(root, 'worktrees', 'hotfix')
      const wtNested = join(wtRoot, 'src')

      mkdirSync(wtGitDir, { recursive: true })
      mkdirSync(wtNested, { recursive: true })
      writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
      writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/fix/urgent\n')
      writeFileSync(join(wtRoot, '.git'), `gitdir: ${wtGitDir}\n`)

      const ctx = readGitContext(wtNested, 'hotfix')
      expect(ctx).toEqual({
        root: wtNested,
        worktreeRoot: wtRoot,
        commonDir: mainGit,
        repoName: 'magic-code',
        branch: 'fix/urgent',
        isWorktree: true,
        isSubmodule: false,
        alias: 'hotfix',
      })
    })
  })

  test('3. submodule：.git 文件指向宿主 .git/modules/... 且无 commondir → isSubmodule=true, isWorktree=false, commonDir=gitDir', () => {
    withTempDir((root) => {
      const hostRepo = join(root, 'host-repo')
      const hostGit = join(hostRepo, '.git')
      const subGitDir = join(hostGit, 'modules', 'deps', 'libfoo')
      const subRoot = join(hostRepo, 'deps', 'libfoo')
      const subNested = join(subRoot, 'include')

      mkdirSync(hostGit, { recursive: true })
      mkdirSync(subGitDir, { recursive: true })
      mkdirSync(subNested, { recursive: true })
      writeFileSync(join(hostGit, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(subGitDir, 'HEAD'), 'ref: refs/heads/v2-stable\n')
      // 相对路径 gitdir，无 commondir 文件
      writeFileSync(join(subRoot, '.git'), 'gitdir: ../../.git/modules/deps/libfoo\n')

      const ctx = readGitContext(subNested)
      expect(ctx).toEqual({
        root: subNested,
        worktreeRoot: subRoot,
        commonDir: subGitDir,
        repoName: 'libfoo',
        branch: 'v2-stable',
        isWorktree: false,
        isSubmodule: true,
      })
      expect(ctx?.commonDir).not.toBe(hostGit)
    })
  })

  test('4. detached HEAD：40 位 SHA-1 与 64 位 SHA-256 均返回 branch=null 与 7 位 shortSha', () => {
    withTempDir((root) => {
      const repo1 = join(root, 'sha1')
      mkdirSync(join(repo1, '.git'), { recursive: true })
      writeFileSync(join(repo1, '.git', 'HEAD'), '4e493ff9313c850287c218117680397a984f386b\n')

      expect(readGitContext(repo1)).toEqual({
        root: repo1,
        worktreeRoot: repo1,
        commonDir: join(repo1, '.git'),
        repoName: 'sha1',
        branch: null,
        shortSha: '4e493ff',
        isWorktree: false,
        isSubmodule: false,
      })

      const repo2 = join(root, 'sha256')
      mkdirSync(join(repo2, '.git'), { recursive: true })
      writeFileSync(join(repo2, '.git', 'HEAD'), 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890\n')

      expect(readGitContext(repo2)).toMatchObject({
        branch: null,
        shortSha: 'abcdef1',
        isWorktree: false,
        isSubmodule: false,
      })
    })
  })

  test('5. 非 Git 父目录（含多子仓）：不向下猜子仓，返回 null', () => {
    withTempDir((root) => {
      const childA = join(root, 'repo-a')
      const childB = join(root, 'repo-b')
      mkdirSync(join(childA, '.git'), { recursive: true })
      mkdirSync(join(childB, '.git'), { recursive: true })
      writeFileSync(join(childA, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(childB, '.git', 'HEAD'), 'ref: refs/heads/dev\n')

      expect(readGitContext(root)).toBeNull()
    })
  })

  test('6. 损坏的 .git 文件或不存在目录返回 null', () => {
    withTempDir((root) => {
      expect(readGitContext(join(root, 'missing'))).toBeNull()

      const broken = join(root, 'broken')
      mkdirSync(broken, { recursive: true })
      writeFileSync(join(broken, '.git'), 'not-a-gitdir-line\n')
      expect(readGitContext(broken)).toBeNull()
    })
  })
})
