/**
 * 界面验收 · 隔离沙地——**一次运行自己的一整套落点**。
 *
 * ## 为什么要整块换，而不是只换几个路径
 *
 * 这一层起的是**真 `cli.ts`**（不是进程内装配），它自己会去读**基础目录**下的
 * `config.json`（不设 `MAGIC_HOME` 时即 `~/.magic/config.json`）、在同一处记授权、
 * 按配置里的 `dataDir` 落库。三处**都由家目录推出来**（`os.homedir()` →
 * `resolveMagicHome()` 的缺省那一支），故这一层其实只做一件事：**给子进程一个换过的
 * `HOME` ＋ 一个换过的 cwd**，配置 / 数据 / 授权 / 工作区就都落在 `mkdtemp` 出来的那一块里了。
 *
 * ⚠️ **换 `HOME` 挡不住 `MAGIC_HOME`**：那一位一旦在环境里，Magic 整棵树就绕过
 * 这块沙地。故子进程的环境里**把它剔掉**（同 `MAGIC_*_API_KEY` 的处置）。
 *
 * ⚠️ **不复制用户真实配置**（那是把真 key 抄进临时目录——还得记得删）。这里写的是
 * **合成配置**：假 key ＋ `baseURL` 指向 loopback 夹具（不起夹具时指向 `127.0.0.1:9`，
 * 一个请求都发不出去）。`MAGIC_<ID>_API_KEY` 一律从子进程环境里剔掉——
 * 「不继承真实供应商凭据」这一条只有在这一步办得到。
 *
 * ⚠️ **别把「换 HOME」当成可选项**：`bun test` 起在用户自己的 shell 里，少换这一处，
 * 用例就会去动他**真的** `~/.magic`（在进程内装配那一层踩过一次，见 `support.ts`
 * 的 `makeStage` 注）。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILE_NAME, MAGIC_DIR, PREFERENCES_FILE_NAME } from '@magic/protocol'
import { removeDir, sweepStaleTempDirs, tempDir, validConfig, writeConfig } from '../tmp.ts'
import { MAGIC_ANCHORS } from './anchors.ts'
import type { UiAnchors } from './driver.ts'

/** 假的 key——**故意一眼看得出是假的**（真要有人把它抄去用，抄不坏任何东西）。 */
export const FAKE_API_KEY = 'sk-fake-test-not-a-real-key'

/** 起不了夹具时指的那个端点（`127.0.0.1:9` ＝ 丢弃端口，连不上、也不出网）。 */
const DEAD_BASE_URL = 'http://127.0.0.1:9/v1'

/** 隔离沙地——四块落点 ＋ 一份交给子进程的环境。 */
export type Sandbox = {
  /** 本次运行的临时根（家目录、工作区、数据都在它下面）。 */
  readonly root: string
  /** 子进程的 `HOME`——配置与授权都从这儿推。 */
  readonly home: string
  /** 子进程的 cwd ＝ 工作区根（配置没写 `workspaceRoots` 时它就是默认根）。 */
  readonly workspace: string
  readonly dataDir: string
  /** 配置文件（`$HOME/.magic/config.json`——加载器的缺省落点，不是随手找个地方）。 */
  readonly configPath: string
  /** 授权文件落点（`$HOME/.magic/grants.json`）——点 `a` 时写的就是它。 */
  readonly grantsPath: string
  /** 交给子进程的环境（已剔凭据、已换 HOME）。 */
  readonly env: Record<string, string>
  /**
   * **被测对象那一侧的词汇**——驱动那几步要等的词由它给（见 `anchors.ts`）。
   *
   * 挂在沙地上是有由头的：沙地本来就是**这一趟跑的是谁**那份适配器（配置 · 库 · 工作区 ·
   * 环境都是照它写的），锚是同一件事的另一面。于是**没显式传锚的那条路**（`scenarios.ts`
   * 今天就是）拿到的仍是 Magic 那一份，行为一字不差；而**换被测命令**时换的是沙地，
   * 驱动一行都不动。
   */
  readonly anchors: UiAnchors
  /**
   * 收摊。**可能是异步的**：沙地被**外借**时，驱动会给它挂一层——主人收摊这一拍
   * 顺手把挂在它上面的共享宿主核销掉（归属见 `driver.ts` 的 `useHost`）。故调用方要
   * `await`，否则「主人收了 ⇒ 宿主没了」这条判据会读到还没落地的那一刻。
   */
  dispose(): void | Promise<void>
}

export type SandboxOptions = {
  /** 模型端点的 `baseURL`——夹具起好了就把它的地址给进来。 */
  readonly baseURL?: string
  /** 模型名——缺省 `MiniMax-M3`（容量内置表命中，状态行 ④ 有分母可看）。 */
  readonly model?: string
  /** 子进程的 `FORCE_COLOR`——缺省 `3`（真彩：帧要留色，查看页要有色可看）。 */
  readonly forceColor?: string
  /** 配置里额外加的键（如 `permissions.rules`）。 */
  readonly config?: Record<string, unknown>
  /** 个人偏好文件（`<magic.base>/preferences.json`）里额外写的键。 */
  readonly preferences?: Record<string, unknown>
  /**
   * **这一趟有没有接供应商**——「0 供应商」那一形原先造不出来。
   *
   * - `'local'`（缺省）：合成那一条（见文件头注）——**既有场景走的就是它，一字不动**；
   * - `'none'`：**干净机器那一形**——配置文件**根本不落**。加载器对「文件不在」走的是
   *   ENOENT 那一支（`config.ts` 的 `loadConfig`：首次运行就是这样），读成
   *   `{ providers: {} }`；于是整条路上一个供应商都没有，而**什么都没被合成出来**。
   *
   * 为什么是「不落文件」而不是「落一份 `{}`」：两者加载结果相同（`dataDir` 都回落到
   * 基础目录），但**文件不在**才是用户那台干净机器的原样——`config-save` 那条保存路
   * （接入时创建它）也才跟着一起被验到。见 `dataDir` 那一处的注。
   */
  readonly provider?: 'local' | 'none'
}

let sweptStaleSandboxes = false

/**
 * 造一块沙地——**目录先建好**，配置按合成形制写死。
 *
 * 工作区根须**已存在**（执行域取 realpath——宁可在装配期响亮失败），故 `ws/` 在这儿建。
 */
export function createSandbox(options: SandboxOptions = {}): Sandbox {
  if (!sweptStaleSandboxes) {
    sweptStaleSandboxes = true
    sweepStaleTempDirs('magic-ui-')
  }
  const root = tempDir('magic-ui-')
  const home = join(root, 'home')
  const workspace = join(root, 'ws')
  const configPath = join(home, MAGIC_DIR, CONFIG_FILE_NAME)
  /**
   * **0 供应商那一形**——配置文件不落，`dataDir` 也就没有那一行可读。
   *
   * 于是它**只剩一个来源**：加载器给空配置补的那一个（`magic.base` ＝ `$HOME/.magic`）。
   * 这里照实跟它对齐（不是「随手挑一个」）：`SessionFacts.dataDir`、产物档案、以及
   * 用例里直接读库那几条，看的是**同一个数**——不然用例会去一个空目录里找记录库，
   * 而它当场读成「什么都没发生」。
   */
  const bare = options.provider === 'none'
  const dataDir = join(home, MAGIC_DIR)

  try {
    for (const dir of [join(home, MAGIC_DIR), workspace, dataDir]) mkdirSync(dir, { recursive: true })

    // `writeConfig(dir, …)` 把 `config.json` 写进那个目录——故给它 `$HOME/.magic/`
    if (!bare) {
      writeConfig(
        join(home, MAGIC_DIR),
        validConfig({
          models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map(choice => [choice, { provider: 'local', model: options.model ?? 'MiniMax-M3' }])),
          providers: {
            local: {
              baseURL: options.baseURL ?? DEAD_BASE_URL,
              apiKey: FAKE_API_KEY,
              vendor: 'minimax', protocol: 'chat-completions',
            },
          },
          // 数据目录**写绝对路径**（不写 `~`）：这块沙地里的路径一眼看得出落在哪儿
          ...options.config,
        }),
      )
    }
    if (options.preferences !== undefined) {
      writeFileSync(join(home, MAGIC_DIR, PREFERENCES_FILE_NAME), JSON.stringify(options.preferences, null, 2), 'utf8')
    }
  } catch (error) {
    // 半成品沙地由**创建者**自己删——抛出去之后没人知道这块目录落在哪儿
    removeDir(root)
    throw error
  }

  return {
    root,
    home,
    workspace,
    dataDir,
    configPath,
    grantsPath: join(home, '.magic', 'grants.json'),
    env: childEnv({ home, forceColor: options.forceColor ?? '3' }),
    anchors: MAGIC_ANCHORS,
    dispose: () => removeDir(root),
  }
}

/**
 * 子进程环境——**父环境照抄，然后摘掉三处不该传下去的、钉死两处色彩口径**。
 *
 * - `MAGIC_*_API_KEY`——真凭据。剔了它，`resolveApiKey` 就只剩配置里那把假 key 可用；
 * - `MAGIC_HOME`——**换 `HOME` 换不掉它**：那一位指哪儿，Magic 那一整棵树
 *   （配置 / 数据 / 授权 / 用户技能）就跟到哪儿，于是子进程会**绕过这块沙地**去读开发者
 *   真那份。沙地要的是「另一个终端」，不是「另一位开发者的机器」；
 * - `NO_COLOR`——它会让 chalk 落到 0 档，而帧要留色（`FORCE_COLOR` 已显式拧到 3 档）；
 * - `HOME`——换成沙地（本文件存在的理由）。
 *
 * 其余照抄（`PATH` 等）——子进程仍要是**真的那个 `bun`**。
 *
 * ⚠️ **色彩两件都要钉**（2026-09-22 独立复核实测）：`FORCE_COLOR=3` **单独拧不动真彩**
 * ——`TERM=xterm-256color` 之下 chalk 把 3 档**降到 2 档**（`chalk.hex('#56b6c2')` 出来的是
 * `38;5;116`，最近的 256 色），只有 `COLORTERM=truecolor` 在才给真彩
 * （实测三组：`FORCE_COLOR=3` 无 COLORTERM ⇒ level 2；加 `COLORTERM=truecolor` ⇒ level 3；
 * 都不给 ⇒ level 0）。而 COLORTERM 原先**靠父环境继承**——于是「同一份代码，从我这台终端跑
 * 出真彩、从另一台跑出 256 色」，帧里的色**不可复现**（独立复核那一趟正是这样红的）。
 * 故本文件把它钉死：沙地要的是**另一个终端**，不是一个**看父环境脸色的**终端。
 */
function childEnv(options: { home: string; forceColor: string }): Record<string, string> {
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^MAGIC_.*_API_KEY$/.test(key)) continue
    if (key === 'MAGIC_HOME') continue
    if (key === 'NO_COLOR') continue
    env[key] = value
  }

  env['HOME'] = options.home
  env['FORCE_COLOR'] = options.forceColor
  // 沙地不读真实用户的登录启动文件：环境由测试给的那一份说了算（`readLoginEnvironment` 的关闭位）
  env['MAGIC_SHELL_ENV'] = 'inherited'
  // 终端名照真终端的来（Ink / chalk 按它判色档）——沙地不是「没有终端」，是「另一个终端」
  env['TERM'] = 'xterm-256color'
  // 真彩那一档要看它（见上注：光有 FORCE_COLOR 会被 TERM 降到 256 色）
  env['COLORTERM'] = 'truecolor'

  return env
}
