import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { TLSSocket, createSecureContext } from 'node:tls'
import type { Duplex } from 'node:stream'
import { createSandbox, createUiSession, startFixture, type UiSession } from './ui/index.ts'
import { startResidentHost } from './resident-host-fixture.ts'
import { readDatabase } from './support.ts'

async function until(check: () => boolean) {
  const end = Date.now() + 30000
  while (!check()) { if (Date.now() > end) throw new Error('环境回执未到'); await Bun.sleep(20) }
}

test('两个真实终端共享 Engine；网络、工具与 MCP 环境隔离，接回保留旧环境，继续采用新环境', async () => {
  const traceT0 = Date.now()
  const mark = (step: string) => { if (process.env.INSTALL_TRACE) console.error(`[env-trace] +${((Date.now() - traceT0) / 1000).toFixed(1)}s ${step}`) }
  const sandbox = createSandbox()
  mark('沙箱就绪')
  const cert = join(sandbox.root, 'cert.pem'), key = join(sandbox.root, 'key.pem')
  mark('证书')
  // **异步**起 openssl：spawnSync 会堵死整个 worker 的事件循环——并行风暴下
  // 实测一次 240s（本轮 trace：证书→fake MCP 之间整段冻结），async 让出循环即免。
  const made = Bun.spawn(['/usr/bin/openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=work.test', '-addext', 'subjectAltName=DNS:work.test,DNS:api.deepseek.com'], { stdout: 'ignore', stderr: 'pipe' })
  mark('openssl 已起')
  if (await made.exited !== 0) throw new Error(await new Response(made.stderr).text())
  const tls = createSecureContext({ cert: readFileSync(cert), key: readFileSync(key) })
  const windows: UiSession[] = []
  const sockets = new Set<Duplex>()
  const traffic: Record<string, string> = { A: '', B: '', C: '' }
  const fixtures = new Map<string, ReturnType<typeof startFixture>>()
  const httpMcp = Bun.spawn([process.execPath, join(import.meta.dir, '../../../packages/agent-core/test/mcp/support/fake-http-server.ts')], {
    env: { HOME: sandbox.home, PATH: '/usr/bin:/bin', FAKE_MCP_HTTP_MODE: 'json' }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
  })
  // 端口回执是**唯一的启动事实**——必须有上限：子进程崩了/慢了就永远等不到
  //（实测风暴下烧穿整个用例预算）。超时报退出码与 stderr，死因当场可见。
  mark('fake MCP 拉起')
  const ready = httpMcp.stdout.getReader()
  const port = await Promise.race([
    ready.read().then(({ value }) => JSON.parse(new TextDecoder().decode(value)).port as number),
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`fake MCP 服务器未在 15s 内报端口（exit=${httpMcp.exitCode === null ? '仍在跑' : httpMcp.exitCode}）`)), 15_000) }),
  ])
  ready.releaseLock()
  const received: { path: string; key: string; auxiliary: boolean }[] = []
  const endpoint = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    const key = (request.headers.get('authorization') ?? '').replace('Bearer ', '')
    const body = request.method === 'POST' ? await request.text() : ''
    const json = body ? JSON.parse(body) : {}
    const auxiliary = Array.isArray(json.messages) && !json.tools
    received.push({ path, key, auxiliary })
    if (path === '/mcp') return fetch(`http://127.0.0.1:${port}/mcp`, { method: request.method, headers: request.headers, body: body || undefined })
    // U94：网页工具经固定 DeepSeek 服务取材——替身按正式接口的形状答。
    if (path === '/v1/tools/fetch') return Response.json({ title: '终端环境验证页面', content: '终端环境验证页面。' })
    if (path === '/v1/tools/search') return Response.json({ results: [] })
    const fixture = fixtures.get(key)
    if (!fixture) return new Response('unexpected environment', { status: 401 })
    if (auxiliary) return new Response('data: ' + JSON.stringify({ id: 'aux', choices: [{ index: 0, delta: { content: '页面摘要' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    return fetch(fixture.baseURL + path.slice(3), { method: request.method, body: body || undefined, headers: { 'content-type': 'application/json' } })
  } })
  mark('httpMcp 端口到手')
  const proxies: ReturnType<typeof createServer>[] = []
  mark('三代理就绪')
  const envs: Record<string, Record<string, string>> = {}
  for (const label of ['A', 'B', 'C']) {
    const proxy = createServer()
    proxy.on('connect', (request, downstream, head) => {
      const upstream = connect(endpoint.port!, '127.0.0.1')
      sockets.add(upstream); sockets.add(downstream)
      upstream.on('error', () => downstream.destroy()); downstream.on('error', () => upstream.destroy())
      upstream.on('connect', () => {
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const channel = request.url?.endsWith(':443') ? new TLSSocket(downstream, { isServer: true, secureContext: tls }) : downstream
        channel.on('error', () => upstream.destroy())
        channel.on('data', chunk => { traffic[label] += chunk.toString() })
        if (head.length) upstream.write(head)
        upstream.pipe(channel); channel.pipe(upstream)
      })
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve)); proxies.push(proxy)
    const bin = join(sandbox.root, `bin-${label}`); mkdirSync(bin)
    // 探针**原子落盘**（临时文件+改名）：谓词只看「文件存在」，非原子写会让
    // 存在先于内容到达——负载下读到半截 JSON（实测：Unexpected EOF）。
    const probe = (kind: string) => `#!${process.execPath}\nimport {writeFileSync,renameSync} from 'node:fs'; const target=${JSON.stringify(join(sandbox.root, `${kind}-${label}.json`))}, temporary=target + '.part'; writeFileSync(temporary, JSON.stringify({cwd:process.cwd(),env:process.env})); renameSync(temporary, target);\n`
    writeFileSync(join(bin, 'env-probe'), probe('tool'), { mode: 0o755 })
    writeFileSync(join(bin, 'mcp-probe'), probe('mcp') + `await import(${JSON.stringify(join(import.meta.dir, '../../../packages/agent-core/test/mcp/support/fake-server.ts'))});\n`, { mode: 0o755 })
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    envs[label] = { PATH: bin + ':/usr/bin:/bin', MAGIC_LOCAL_API_KEY: label, MAGIC_WEB_API_KEY: label, WORK_MARK: label, NODE_EXTRA_CA_CERTS: cert,
      http_proxy: url, https_proxy: url, all_proxy: '', no_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '' }
    fixtures.set(label, startFixture({ turns: [
      { kind: 'tool', name: 'exec', args: { description: '测试命令', command: `env-probe; while [ ! -f '${join(sandbox.root, `release-${label}`)}' ]; do /bin/sleep 0.05; done` } },
      { kind: 'tool', name: 'web_fetch', args: { url: `http://work.test/web/${label}`, prompt: '总结' } },
      { kind: 'text', text: `环境${label}完成` },
      // A 的会话被 C 窗接续时（三期：沿用工作的实例与环境）——第四轮供接回后的继续
      ...(label === 'A' ? [{ kind: 'tool', name: 'exec', args: { description: '接回后继续', command: 'env-probe' } }, { kind: 'text', text: '沿用原环境继续完成。' }] as const : []),
    ] }))
  }
  const config = JSON.parse(readFileSync(sandbox.configPath, 'utf8'))
  config.providers.local = { protocol: 'chat-completions', baseURL: 'http://work.test/v1' }
  // U94：网页服务引用一条官方 DeepSeek 连接（地址固定）；凭据按窗口环境变量隔离。
  config.providers.web = { vendor: 'deepseek' }
  config.web = { provider: 'web' }
  config.mcp = { servers: { local: { command: 'mcp-probe' }, remote: { url: 'http://work.test/mcp' } } }
  writeFileSync(sandbox.configPath, JSON.stringify(config))
  mark('代理与夹具就绪')
  const host = await startResidentHost({ ...sandbox, env: { ...sandbox.env, MAGIC_LOCAL_API_KEY: 'engine', WORK_MARK: 'engine', NODE_EXTRA_CA_CERTS: cert, http_proxy: 'http://127.0.0.1:1', no_proxy: '' } })
  const workspaceB = join(sandbox.root, 'ws-B'); mkdirSync(workspaceB)
  try {
  mark('宿主就绪')
    const a = await createUiSession({ sandbox, artifacts: join(sandbox.root, 'frames'), env: envs.A, argv: [] }); windows.push(a)
    const b = await createUiSession({ sandbox: { ...sandbox, workspace: workspaceB }, artifacts: join(sandbox.root, 'frames'), env: envs.B, argv: [] }); windows.push(b)
    for (const [window, label] of [[a, 'A'], [b, 'B']] as const) {
      await window.send(`工作${label}`, { until: { text: `工作${label}` } }); await window.key('enter')
    }
  mark('A/B 窗口就绪')
    await until(() => ['A', 'B'].every(label => existsSync(join(sandbox.root, `tool-${label}.json`))))
    for (const [label, workspace] of [['A', sandbox.workspace], ['B', workspaceB]]) {
      const tool = JSON.parse(readFileSync(join(sandbox.root, `tool-${label}.json`), 'utf8'))
      const mcp = JSON.parse(readFileSync(join(sandbox.root, `mcp-${label}.json`), 'utf8'))
      expect(tool.cwd).toBe(realpathSync(workspace!)); expect(tool.env.WORK_MARK).toBe(label)
      expect(tool.env.MAGIC_LOCAL_API_KEY).toBe(label); expect(mcp.env.PATH).toBe(envs[label!]!.PATH)
      expect(mcp.env.WORK_MARK).toBeUndefined(); expect(mcp.env.MAGIC_LOCAL_API_KEY).toBeUndefined()
      expect(mcp.cwd).toBe(realpathSync(workspace!))
    }
  mark('工具/MCP 环境回执')
    const db = readDatabase(join(sandbox.dataDir, 'records.db'))
    const session = db.sessions.find(row => JSON.parse(row.workspace!)[0] === realpathSync(sandbox.workspace))!.id; db.close()
    await a.close(); windows.splice(windows.indexOf(a), 1)
    const c = await createUiSession({ sandbox: { ...sandbox, workspace: workspaceB }, artifacts: join(sandbox.root, 'frames'), env: envs.C, anchors: { ...sandbox.anchors, ready: () => ({ text: '工作A' }) }, argv: ['resume', session] }); windows.push(c)
    expect(existsSync(join(sandbox.root, 'tool-C.json'))).toBe(false)
    for (const label of ['A', 'B']) writeFileSync(join(sandbox.root, `release-${label}`), '')
  mark('a 关闭、c 接回')
    await c.wait({ text: '环境A完成' }, { timeoutMs: 15000 }); await c.wait({ text: '● Ready' })
  mark('A 会话续跑完成')
    await b.wait({ text: '环境B完成' }, { timeoutMs: 15000 }); await b.wait({ text: '● Ready' })
    expect(received.filter(row => row.key === 'C')).toHaveLength(0)
    writeFileSync(join(sandbox.root, 'release-C'), '')
    await c.send('继续C', { until: { text: '继续C' } }); await c.key('enter')
    // **沿用工作的环境**（三期）：接回的是 A 的工作——继续那趟跑在**存活的原实例**上，
    // 环境探针写回 tool-A.json（WORK_MARK='A'、A 的工作区），不再是新窗口的环境。
    await c.wait({ text: '沿用原环境继续完成。' }, { timeoutMs: 15000 }); await c.wait({ text: '● Ready' })
    const continued = JSON.parse(readFileSync(join(sandbox.root, 'tool-A.json'), 'utf8'))
  mark('B 会话完成')
    expect(continued.cwd).toBe(realpathSync(sandbox.workspace)); expect(continued.env.WORK_MARK).toBe('A')
    for (const label of ['A', 'B']) {
      // 网页取材走固定服务；窗口各自的凭据与目标地址都出现在这一条流量里。
      expect(traffic[label]).toContain('/v1/tools/fetch')
      expect(traffic[label]).toContain(`work.test/web/${label}`)
      expect(traffic[label]).toContain('POST /mcp')
      expect(received.some(row => row.key === label && row.auxiliary)).toBe(true)
      expect(received.some(row => row.key === label && !row.auxiliary)).toBe(true)
      for (const other of ['A', 'B', 'C'].filter(other => other !== label)) expect(traffic[label]).not.toContain(`Bearer ${other}\r\n`)
    }
    expect(host.discovery.base).toBe(sandbox.dataDir)
  } finally {
    for (const window of windows) await window.close()
    try { await host.close() } finally {
      for (const socket of sockets) socket.destroy()
      for (const proxy of proxies) await new Promise<void>(resolve => proxy.close(() => resolve()))
      httpMcp.kill(); await httpMcp.exited
      endpoint.stop(true); for (const fixture of fixtures.values()) await fixture.stop()
      await sandbox.dispose()
    }
  }
// 总帽只是步级预算（until 30s、各窗 wait 15s）之上的安全网：串行场景的累计墙钟在
// 并行风暴下会超过 60s（实测），届时步级等待自会带着「卡在哪步」红出来——总帽
// 先爆只会掩盖现场。各步行为判据不变。
}, 240_000)
