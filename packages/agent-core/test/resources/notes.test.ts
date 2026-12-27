import { afterEach, expect, spyOn, test } from 'bun:test'
import fs, { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkingNotes } from '../../src/resources/notes.ts'

const roots: string[] = []
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true })
})

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'magic-notes-'))
  roots.push(base)
  const notes = createWorkingNotes(base, 'session')
  const path = join(notes.directory, 'MEMORY.md')
  return { base, notes, path }
}

test('读取不建目录；仅主题时有真实入口，分页变化不混拼', async () => {
  const { base, notes } = await fixture()
  expect((await notes.read()).status).toBe('empty')
  expect(await readdir(base)).toEqual([])

  const topic = join(notes.directory, 'topic.md')
  await notes.writeTarget!(notes.resolve(topic)!, { text: '甲乙\n丙丁' })
  expect(await notes.read()).toMatchObject({ status: 'entry-missing', files: ['topic.md'] })

  const first = (await notes.read({ path: 'topic.md', lines: 1 })).page!
  expect(first).toMatchObject({ text: '甲乙\n', from: 1, through: 1, totalLines: 2, next: 2, complete: false })

  const rest = (await notes.read({ path: 'topic.md', from: 2, cursor: first.cursor })).page!
  expect(rest).toMatchObject({ text: '丙丁', from: 2, through: 2, complete: true })
  expect(rest.next).toBeUndefined()

  await writeFile(topic, '新甲乙\n丙丁')
  expect((await notes.read({ path: 'topic.md', from: 2, cursor: first.cursor })).status).toBe('changed')
  await expect(notes.read({ path: 'topic.md', from: 3 })).rejects.toThrow('已越过末尾')
})

test('空笔记读到「共 0 行、已读完」，不报越界；写完仍是 0 行', async () => {
  const { notes, path } = await fixture()
  await notes.writeTarget!(notes.resolve(path)!, { text: '' })

  const page = (await notes.read()).page!
  expect(page).toMatchObject({ text: '', from: 1, through: 0, totalLines: 0, complete: true })
  expect(page.next).toBeUndefined()
})

test('readTarget / editTarget / writeTarget 遵循完整读取回执与并发控制', async () => {
  const { notes, path } = await fixture()
  await notes.writeTarget!(notes.resolve(path)!, { text: '开头\n' + 'a'.repeat(40000) + '\n末尾' })

  await expect(notes.writeTarget!(notes.resolve(path)!, { text: '未读覆盖' })).rejects.toThrow('完整读取')
  expect(await notes.editTarget!(notes.resolve(path)!, '末尾', '新末尾')).toBe(3)
  expect((await readFile(path, 'utf8')).endsWith('新末尾')).toBe(true)

  await notes.readTarget!(notes.resolve(path)!, { lines: 1 })
  await expect(notes.writeTarget!(notes.resolve(path)!, { text: '部分读覆盖' })).rejects.toThrow('完整读取')

  for (let from: number | undefined = 1; from !== undefined;) {
    const page = await notes.readTarget!(notes.resolve(path)!, { from })
    from = page.note?.next
  }

  await writeFile(path, '用户外部编辑')
  await expect(notes.writeTarget!(notes.resolve(path)!, { text: '陈旧覆盖' })).rejects.toThrow('完整读取')
  expect(await readFile(path, 'utf8')).toBe('用户外部编辑')

  for (let from: number | undefined = 1; from !== undefined;) {
    const page = await notes.readTarget!(notes.resolve(path)!, { from })
    from = page.note?.next
  }

  const other = notes.fork()
  await expect(other.writeTarget!(other.resolve(path)!, { text: '另一调用者' })).rejects.toThrow('完整读取')
  await notes.writeTarget!(notes.resolve(path)!, { text: '已重读更新' })
  expect(await readdir(notes.directory)).toEqual(['MEMORY.md'])
})

test('自身范围不跟符号链接，不扩权到其他会话或目录', async () => {
  const { base, notes, path } = await fixture()
  expect(notes.resolve(join(base, 'notes', 'other', 'MEMORY.md'))).toBeUndefined()
  await mkdir(notes.directory, { recursive: true })
  const external = join(base, 'external.md')
  await writeFile(external, '用户内容')
  await symlink(external, path)

  expect(() => notes.resolve(path)).toThrow('符号链接')
  await expect(notes.read()).rejects.toThrow('符号链接')
  await expect(notes.read({ path: '../other/MEMORY.md' })).rejects.toThrow('规范相对路径')
  expect(await readFile(external, 'utf8')).toBe('用户内容')
})

test('保存前取消与同目录临时文件取消后均不截断原正文且无残留', async () => {
  const { notes, path } = await fixture()
  await notes.writeTarget!(notes.resolve(path)!, { text: '原正文' })
  await notes.readTarget!(notes.resolve(path)!)

  const aborted = new AbortController()
  aborted.abort()
  await expect(notes.writeTarget!(notes.resolve(path)!, { text: '新正文' }, { signal: aborted.signal })).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe('原正文')

  await notes.writeTarget!(notes.resolve(path)!, { text: '保存前的完整正文' })
  await notes.readTarget!(notes.resolve(path)!)

  const controller = new AbortController()
  let saving = false
  const probe = await fs.open(path, 'r')
  const prototype = Object.getPrototypeOf(probe) as typeof probe
  await probe.close()
  const sync = prototype.sync
  const spy = spyOn(prototype, 'sync').mockImplementation(async function (this: typeof probe) {
    await sync.call(this)
    const temporary = (await readdir(notes.directory)).find(name => name.startsWith('.note-'))!
    expect(await readFile(join(notes.directory, temporary), 'utf8')).toBe('新的完整正文')
    expect(await readFile(path, 'utf8')).toBe('保存前的完整正文')
    saving = true
    controller.abort()
  })

  try {
    await expect(
      notes.writeTarget!(notes.resolve(path)!, { text: '新的完整正文' }, { signal: controller.signal }),
    ).rejects.toThrow()
    expect(saving).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('保存前的完整正文')
    expect(await readdir(notes.directory)).toEqual(['MEMORY.md'])
  } finally {
    spy.mockRestore()
  }
})

test('两个调用者同时覆盖同一版本只允许一个提交', async () => {
  const { notes, path } = await fixture()
  await notes.writeTarget!(notes.resolve(path)!, { text: '初始完整正文' })
  const other = notes.fork()
  await notes.readTarget!(notes.resolve(path)!)
  await other.readTarget!(other.resolve(path)!)

  const outcomes = await Promise.allSettled([
    notes.writeTarget!(notes.resolve(path)!, { text: '第一份完整正文' }),
    other.writeTarget!(other.resolve(path)!, { text: '第二份完整正文' }),
  ])
  expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
  expect(await readFile(path, 'utf8')).toBe('第一份完整正文')
  expect(await readdir(notes.directory)).toEqual(['MEMORY.md'])
})
