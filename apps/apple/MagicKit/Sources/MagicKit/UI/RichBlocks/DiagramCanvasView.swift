import SwiftUI

struct DiagramCanvasView: View {
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var inspecting = false
    @State private var scale = 1.0
    @GestureState private var zoom = 1.0
    let diagram: RichDiagram

    private func graph() -> some View {
        Canvas { [style] context, size in
            let ratio = min(size.width / diagram.width, size.height / diagram.height)
            context.translateBy(x: (size.width - diagram.width * ratio) / 2, y: (size.height - diagram.height * ratio) / 2)
            context.scaleBy(x: ratio, y: ratio)
            func label(_ text: String, at point: CGPoint) {
                context.draw(Text(text).font(.system(size: 12)).foregroundStyle(style.primary), at: point)
            }
            func arrow(_ a: CGPoint, _ b: CGPoint) {
                let angle = atan2(b.y - a.y, b.x - a.x)
                var triangle = Path()
                triangle.addLines([b] + [-0.42, 0.42].map {
                    CGPoint(x: b.x - 7 * cos(angle + $0), y: b.y - 7 * sin(angle + $0))
                })
                context.fill(triangle, with: .color(style.muted))
            }
            for edge in diagram.edges {
                let points = edge.points.map { CGPoint(x: $0.x, y: $0.y) }
                var path = Path()
                path.addLines(points)
                context.stroke(path, with: .color(style.muted), style: StrokeStyle(lineWidth: edge.style == .thick ? 2 : 1, dash: edge.style == .dotted ? [3, 3] : []))
                if points.count > 1 {
                    if edge.hasArrowStart { arrow(points[1], points[0]) }
                    if edge.hasArrowEnd { arrow(points[points.count - 2], points[points.count - 1]) }
                }
                if let title = edge.label, let point = edge.labelAt { label(title, at: CGPoint(x: point.x, y: point.y)) }
            }
            for node in diagram.nodes {
                let box = CGRect(x: node.x - node.width / 2, y: node.y - node.height / 2, width: node.width, height: node.height)
                let path: Path
                switch node.shape {
                case "diamond":
                    var diamond = Path()
                    diamond.addLines([CGPoint(x: box.midX, y: box.minY), CGPoint(x: box.maxX, y: box.midY),
                                      CGPoint(x: box.midX, y: box.maxY), CGPoint(x: box.minX, y: box.midY)])
                    diamond.closeSubpath()
                    path = diamond
                case "circle": path = Path(ellipseIn: box)
                default: path = Path(roundedRect: box, cornerRadius: 6)
                }
                context.fill(path, with: .color(style.elevated))
                context.stroke(path, with: .color(style.edge), lineWidth: 0.5)
                label(node.label, at: CGPoint(x: node.x, y: node.y))
            }
        }
    }

    var body: some View {
        Button { scale = 1; inspecting = true } label: {
            graph().frame(height: 200).background(style.bg).contentShape(Rectangle())
                .overlay(alignment: .topTrailing) { Image(systemName: "arrow.up.left.and.arrow.down.right").padding(8) }
        }.buttonStyle(.plain).accessibilityLabel(lang("放大图表", "Expand diagram"))
        .richInspector(isPresented: $inspecting) {
            VStack {
                HStack {
                    Button { scale /= 1.2 } label: { Text("−").inspectorControl() }
                        .accessibilityLabel(lang("缩小", "Zoom out"))
                    Button { scale = 1 } label: { Text(scale.formatted(.percent.precision(.fractionLength(0)))).inspectorControl() }
                        .accessibilityHint(lang("还原缩放", "Reset zoom"))
                    Button { scale *= 1.2 } label: { Text("+").inspectorControl() }
                        .accessibilityLabel(lang("放大", "Zoom in"))
                    Spacer()
                    Button { inspecting = false } label: { Text(lang("关闭", "Close")).inspectorControl() }
                }.padding()
                ScrollView([.horizontal, .vertical]) {
                    graph().frame(width: diagram.width * scale * zoom, height: diagram.height * scale * zoom).padding()
                }.defaultScrollAnchor(.center)
                    .simultaneousGesture(MagnifyGesture().updating($zoom) { value, state, _ in state = value.magnification }
                        .onEnded { scale *= $0.magnification })
            }.foregroundStyle(style.primary).background(style.bg)
            #if os(macOS)
            .frame(minWidth: 720, minHeight: 520)
            #endif
        }
    }
}
