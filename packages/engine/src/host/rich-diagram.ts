import { Graph, layout, type EdgeLabel, type GraphLabel, type NodeLabel } from '@dagrejs/dagre'
import { displayWidth, parseFlowchart, type Direction, type MermaidEdge, type MermaidNode } from 'mermaid-glyph'
import type { NativeBoardTask, RichDiagram } from '@magic/protocol'

/** Mermaid 和协作看板共用 Sugiyama 布局，点位与文字均以 pt 传给原生 Canvas。 */
function diagram(nodes: MermaidNode[], edges: MermaidEdge[], direction: Direction): RichDiagram {
  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true })
  graph.setGraph({ rankdir: direction === 'TD' ? 'TB' : direction, marginx: 12, marginy: 12 })
  for (const node of nodes) {
    const lines = node.label.split('\n')
    graph.setNode(node.id, {
      width: Math.max(64, ...lines.map(line => displayWidth(line) * 8 + 28)),
      height: lines.length * 18 + 18,
    })
  }
  edges.forEach(({ source, target, label }, index) => {
    const size = label ? { width: displayWidth(label) * 8, height: 18 } : {}
    graph.setEdge(source, target, size, String(index))
  })
  layout(graph)
  return {
    width: graph.graph().width!,
    height: graph.graph().height!,
    nodes: nodes.map(({ id, ...node }) => {
      const { x, y, width, height } = graph.node(id)
      return { ...node, x: x!, y: y!, width, height }
    }),
    edges: edges.map(({ source, target, ...edge }, index) => {
      const { x, y, points } = graph.edge(source, target, String(index))
      return { ...edge, points: points!, ...(edge.label ? { labelAt: { x: x!, y: y! } } : {}) }
    }),
  }
}

export function mermaidDiagram(source: string): RichDiagram | undefined {
  // Mermaid Glyph 只支持流程图。其它语法连同未写完的图保留为原文代码块。
  try {
    const { nodes, edges, direction } = parseFlowchart(source)
    if (nodes.size) return diagram([...nodes.values()], edges, direction)
  } catch {
    return undefined
  }
}

export function boardDiagram(tasks: readonly NativeBoardTask[]): RichDiagram | undefined {
  const edges = tasks.flatMap(task => task.dependsOn.map((source): MermaidEdge => ({
    source, target: task.id, style: 'solid', hasArrowStart: false, hasArrowEnd: true,
  })))
  if (!edges.length) return undefined
  const nodes = tasks.map(({ id, title }): MermaidNode => ({ id, label: title, shape: 'rounded' }))
  return diagram(nodes, edges, 'LR')
}
