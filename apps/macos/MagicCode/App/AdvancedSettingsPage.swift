import SwiftUI

struct AdvancedSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    @ObservedObject var drafts: SettingsDrafts
    @State private var selectedBaseTarget: URL?
    @State private var confirmIntegrationRemoval = false
    @State private var ackTimeoutError: String?

    private var baseTarget: URL { selectedBaseTarget ?? model.effectiveBase }
    private var canChangeBase: Bool { !model.engineBusy && (!model.isCurrent || model.canChangeData) }

    var body: some View {
        let rootsDraft = drafts.draft("roots", .object(["roots": snapshot.configuration["workspaceRoots"]]), stamp: snapshot.stamp)
        let ackInitial: String = snapshot.configuration["ackTimeoutMs"].number.map { String(Int($0)) } ?? ""
        let diagnosticsDraft = drafts.draft("diagnostics", .object([
            "type": .string("diagnostics.set"),
            "debugMode": .bool(model.diagnostics.debugMode),
            "logLevel": .string(model.diagnostics.logLevel.rawValue),
            "ackTimeoutMs": .string(ackInitial)
        ]), stamp: snapshot.stamp)

        VStack(alignment: .leading, spacing: 20) {
            SettingsCard(title: "数据基础目录") {
                SettingsPath(label: "当前基础目录", path: model.effectiveBase.path) { model.copyText(model.effectiveBase.path) }
                SettingsPath(label: "配置文件", path: snapshot.configPath) { model.copyText(snapshot.configPath) }
                Text("服务实例：\(model.identity?.serviceInstance ?? "未连接")").font(.caption).foregroundStyle(.secondary).textSelection(.enabled)

                Divider()

                SettingsPath(label: "目标目录", path: baseTarget.path) { model.copyText(baseTarget.path) }
                HStack(spacing: 8) {
                    Button("Finder 定位配置") { revealSettingPath(snapshot.configPath) }
                    Spacer()
                    Button("选择目录…") { settingsDirectory { selectedBaseTarget = $0 } }.disabled(!canChangeBase)
                    Button("使用默认位置") { selectedBaseTarget = model.userHome }.disabled(!canChangeBase)
                    Button("切换位置") { model.changeBase(baseTarget) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!canChangeBase || baseTarget.resolvingSymlinksInPath() == model.effectiveBase.resolvingSymlinksInPath())
                }
                Text("配置与数据使用基础目录下的 .magic；切换不搬迁或删除原位置数据。")
                    .font(.caption).foregroundStyle(.secondary)
                if !canChangeBase {
                    Text("切换前需确认 Engine 已停止，或没有所属工作责任。").font(.caption).foregroundStyle(MagicStyle.warning)
                }
            }.id("data")

            WorkspaceRootsSection(model: model, snapshot: snapshot, drafts: drafts, draft: rootsDraft)
                .id("roots")

            DiagnosticsSection(model: model, snapshot: snapshot, drafts: drafts, draft: diagnosticsDraft, ackTimeoutError: $ackTimeoutError)
                .id("diagnostics")

            SettingsCard(title: "证据目录（evidencePaths）") {
                if model.evidencePaths.isEmpty {
                    Text("当前会话与投影未报告额外证据目录。").font(.caption).foregroundStyle(.secondary)
                } else {
                    ForEach(model.evidencePaths, id: \.self) { path in
                        HStack(alignment: .top, spacing: 8) {
                            Text(path).font(.system(.callout, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                            Button("复制") { model.copyText(path) }.controlSize(.small)
                            Button("Finder 打开") { revealSettingPath(path) }.controlSize(.small)
                        }
                        if path != model.evidencePaths.last { Divider() }
                    }
                }
            }

            SettingsCard(title: "系统集成") {
                HStack(alignment: .top, spacing: 12) {
                    MagicIcon(name: "exclamationmark.triangle", size: 32)
                    VStack(alignment: .leading, spacing: 5) {
                        Text("移除系统集成并退出").font(.headline)
                        Text("撤销 App 登录项并退出，CLI、Engine、记录和配置保留。").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("移除…", role: .destructive) { confirmIntegrationRemoval = true }
                        .accessibilityIdentifier("remove-integration")
                }
            }
        }
        .onChange(of: model.effectiveBase) { _, _ in selectedBaseTarget = nil }
        .confirmationDialog("移除系统集成并退出", isPresented: $confirmIntegrationRemoval, titleVisibility: .visible) {
            Button("移除并退出", role: .destructive) { model.uninstallIntegration() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("撤销 App 登录项并退出 Magic Code，之后可在 Finder 删除 App。CLI 与 Engine 继续可用，运行中的工作、记录和配置保留。")
        }
    }
}

private struct WorkspaceRootsSection: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    let drafts: SettingsDrafts
    @ObservedObject var draft: SettingsDraft

    var body: some View {
        SettingsCard(title: "工作区根目录（workspaceRoots）") {
            Toggle("显式指定工作区根", isOn: Binding(
                get: { draft.value["roots"] != .null },
                set: { draft.put("roots", $0 ? .array([]) : .null) }
            ))
            if draft.value["roots"] != .null {
                let paths = draft.strings("roots").wrappedValue
                ForEach(paths.indices, id: \.self) { index in
                    HStack(spacing: 8) {
                        TextField("目录路径", text: Binding(
                            get: { index < paths.count ? paths[index] : "" },
                            set: { newValue in
                                var next = paths
                                if index < next.count { next[index] = newValue; draft.put("roots", .strings(next)) }
                            }
                        )).textFieldStyle(.roundedBorder)
                        Button {
                            var next = paths; next.swapAt(index, index - 1); draft.put("roots", .strings(next))
                        } label: { Image(systemName: "arrow.up") }.disabled(index == 0)
                        Button {
                            var next = paths; next.swapAt(index, index + 1); draft.put("roots", .strings(next))
                        } label: { Image(systemName: "arrow.down") }.disabled(index + 1 == paths.count)
                        Button {
                            var next = paths; next.remove(at: index); draft.put("roots", .strings(next))
                        } label: { Image(systemName: "minus.circle") }
                    }
                }
                Button("添加根目录…", systemImage: "plus") {
                    settingsDirectory { url in
                        var next = paths
                        if !next.contains(url.path) { next.append(url.path); draft.put("roots", .strings(next)) }
                    }
                }
            }
            Text("默认放行；禁止清单只保留 rm / shred / srm（指路 trash）与 su。sudo 走终端密码组件。").font(.caption).foregroundStyle(.secondary)
            DraftFooter(
                model: model,
                draft: draft,
                key: "roots",
                boundary: "留空使用启动目录；第一项为默认根。新任务采用，当前任务保持不变。",
                cancel: { drafts.discard("roots") },
                action: { .object(["type": .string("workspace.set"), "roots": draft.value["roots"]]) }
            )
        }
    }
}

private struct DiagnosticsSection: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    let drafts: SettingsDrafts
    @ObservedObject var draft: SettingsDraft
    @Binding var ackTimeoutError: String?

    var body: some View {
        SettingsCard(title: "诊断与日志") {
            HStack {
                MagicIcon(name: "waveform.path.ecg", size: 32)
                VStack(alignment: .leading, spacing: 3) {
                    Text(model.phase.text).font(.headline)
                    Text(model.logProblem ?? "App 日志写入正常").font(.caption).foregroundStyle(model.logProblem == nil ? Color.secondary : MagicStyle.danger)
                }
            }

            Toggle("调试模式（主工作台检查器显示运行诊断）", isOn: draft.flag("debugMode"))
                .accessibilityIdentifier("debug-mode")
            Picker("日志等级", selection: draft.field("logLevel")) {
                ForEach(LogLevel.allCases, id: \.rawValue) { Text($0.rawValue).tag($0.rawValue) }
            }.accessibilityIdentifier("log-level")

            HStack {
                Text("交付确认超时（ackTimeoutMs，留空默认）").font(.callout)
                Spacer()
                TextField("毫秒正整数", text: draft.field("ackTimeoutMs"))
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 120)
                Button("保存超时") {
                    let trimmed = draft.value["ackTimeoutMs"].text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty {
                        ackTimeoutError = nil
                        model.applySettings(.object(["type": .string("coordination.set"), "ackTimeoutMs": .null]), stamp: snapshot.stamp, key: "ack-timeout")
                    } else if let ms = Int(trimmed), ms > 0 {
                        ackTimeoutError = nil
                        model.applySettings(.object(["type": .string("coordination.set"), "ackTimeoutMs": .number(Double(ms))]), stamp: snapshot.stamp, key: "ack-timeout")
                    } else {
                        ackTimeoutError = "ackTimeoutMs 须为正整数或留空。"
                    }
                }.disabled(model.settingsBusy)
            }
            if let ackTimeoutError { Text(ackTimeoutError).font(.caption).foregroundStyle(MagicStyle.danger) }
            if !snapshot.configuration["diagnosticsNote"].text.isEmpty {
                Text(snapshot.configuration["diagnosticsNote"].text).font(.caption).foregroundStyle(.secondary)
            }

            SettingsPath(label: "日志目录", path: model.logDirectory) { model.copyText(model.logDirectory) }
            HStack {
                Button("在 Finder 打开日志目录") { NSWorkspace.shared.open(URL(fileURLWithPath: model.logDirectory)) }.disabled(model.logDirectory.isEmpty)
            }

            DraftFooter(
                model: model,
                draft: draft,
                key: "diagnostics",
                boundary: "保存后运行中入口随后采用调试模式与日志等级。",
                cancel: { drafts.discard("diagnostics") },
                action: {
                    .object([
                        "type": .string("diagnostics.set"),
                        "debugMode": draft.value["debugMode"],
                        "logLevel": draft.value["logLevel"]
                    ])
                }
            )
        }
    }
}
