export const OUTPUT_REJECTED = '已拒绝——未执行'

export const OUTPUT_CANCELED_BEFORE_RUN = '已取消——未执行'

export const OUTPUT_INVALID_ARGS = '参数解析不出——未执行\n模型可做：对照工具的参数说明重新给成形参数'

export const externalFailedOutput = (reason: string): string =>
  `未收到结果，远端可能已执行；核对后再决定是否重试（${reason}）`

export const externalNotSentOutput = (reason: string): string =>
  `未发出——本次调用没有送出去（${reason}）；远端不会执行`

export const externalCanceledOutput = (): string =>
  '已取消——已停止等待并发出取消请求（取消不等于远端撤销，未收到结果）'

export const externalRefusedOutput = (text: string): string =>
  text === '' ? '外部工具报错（服务器没给说明）' : `外部工具报错：${text}`

export const externalEmptyOutput = (): string => '[服务器回了空结果——这次调用是成功的]'

export const externalPartNote = (
  type: string,
  mimeType: string | undefined,
  bytes: number | undefined,
): string =>
  `[${type} 部件${mimeType === undefined ? '' : `（${mimeType}）`}` +
  `${bytes === undefined ? '' : `：${bytes} 字节`}——本版不解析这类内容，未保留]`

export const unknownToolOutput = (name: string): string =>
  `未注册的工具：${name}\n模型可做：核对工具名（看系统提示词的工具清单）后重发`

export const crashedOutput = (message: string): string =>
  `工具执行异常：${message}\n模型可做：换一种做法或修正后重试\n需要用户：无（异常已自动留证在执行器日志，报障时一并给）`

export const agentFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：核对成员与看板状态（agent status / board read）、修正参数后重试`

export const skillReadFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：核对技能名与主文路径`

export const historyReadFailedOutput = (reason: string): string =>
  `历史读取失败：${reason}\n模型可做：核对定位参数（before 往前翻页 / entry+offset 看单条）`

export const detachedToolOutput = (tool: string, id: string, outputPath: string): string =>
  `工具 ${tool} 仍在后台运行：编号 ${id}，结果完成后将写入 ${outputPath}。` +
  `结束后会收到完成通知；如需等待或停止，可调用 background(wait/stop)。\n[已转后台 ${id} · ${tool}]`
