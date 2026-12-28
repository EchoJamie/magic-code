// 由 bun scripts/codegen-swift-protocol.ts 从 TUI 生成。
import MagicKit

enum TerminalStatusSample {
    static let defaults: [StatusLineCell] = [.session, .branch, .model, .context]
    static let heading = "● Working"
    static let columns = 11
    static let cells: [(kind: StatusLineCell, text: String, columns: Int)] = [
        (.workspace, "   /示例/项目", 13),
        (.reasoning, "   默认", 7),
        (.context, "   12.4k/200k ctx", 17),
        (.branch, "   ⎇ main", 9),
        (.session, "   设置示例", 11),
        (.model, "   Spell", 8),
    ]
}
