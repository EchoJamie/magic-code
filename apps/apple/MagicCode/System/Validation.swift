import AppKit
import MagicKit
import ServiceManagement

extension AppModel {
    func validationAllows(_ capability: String) -> Bool {
        #if DEBUG
        guard isValidation, Self.systemTestRoot(bundle: .main)?.path == userHome.path,
              let data = try? Data(contentsOf: userHome.appendingPathComponent("system-authorization.json")),
              let grant = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              grant["bundle"] as? String == Bundle.main.bundleIdentifier else { return false }
        return (grant["allow"] as? [String])?.contains(capability) == true
        #else
        return false
        #endif
    }

    #if DEBUG
    private var auditFile: URL { userHome.appendingPathComponent("system-notification-requests.json") }

    private func auditRequests() throws -> [[String: Any]] {
        guard FileManager.default.fileExists(atPath: auditFile.path) else { return [] }
        guard let rows = try JSONSerialization.jsonObject(with: Data(contentsOf: auditFile)) as? [[String: Any]]
        else { throw WireError.invalid("通知验收记录无效") }
        return rows
    }

    func setupValidation() {
        notifications?.deliveryAudit = { [weak self] delivery in
            guard let self, canChangeNotifications else { return false }
            do {
                var rows = try auditRequests()
                guard rows.count < 5 else { return false }
                rows.append(["identifier": delivery.identifier, "title": delivery.title, "body": delivery.body,
                             "ids": delivery.ids, "at": Date().timeIntervalSince1970])
                try PrivateFiles.write(JSONSerialization.data(withJSONObject: rows), to: auditFile)
                return true
            } catch { integrationNote.show(error.localizedDescription, isError: true); return false }
        }
    }

    func validationEvent(_ event: [String: String]) {
        if let data = try? JSONEncoder().encode(event) { FileHandle.standardOutput.write(data + Data([10])) }
    }

    func validationTick(changes: [String]) async {
        let windows = LongLivedWindows.shared
        let policy = windows.current() == .regular ? "regular" : "accessory"
        // 普通隔离启动只记录窗口策略，不接受系统命令。
        guard let notifications, Self.systemTestRoot(bundle: .main)?.path == userHome.path else {
            let state: [String: Any] = ["policy": policy, "presentWindows": windows.presentCount, "changes": changes]
            try? PrivateFiles.write(JSONSerialization.data(withJSONObject: state), to: userHome.appendingPathComponent("activation-policy.json"))
            return
        }

        let path = userHome.appendingPathComponent("system-command.json")
        var command: String?
        if let data = try? Data(contentsOf: path), let request = try? JSONDecoder().decode([String: String].self, from: data),
           let action = request["action"], (try? FileManager.default.removeItem(at: path)) != nil {
            command = action
            switch action {
            case "refresh-connection": refreshAfterWake()
            case "restore-login": launchAtLogin = false
            case "restore-notifications" where canChangeNotifications:
                notificationsEnabled = false
                do { notifications.removeNotifications(identifiers: try auditRequests().compactMap { $0["identifier"] as? String }) }
                catch { integrationNote.show(error.localizedDescription, isError: true) }
            default: break
            }
        }
        await notifications.refreshAuthorization()
        let selected = workbench.session?.id
        let notice = works.first { $0.session == selected }?.currentNotice
        let state: [String: Any] = [
            "bundle": Bundle.main.bundleIdentifier ?? "", "root": userHome.path,
            "phase": String(describing: phase), "isCurrent": store.connected,
            "serviceInstance": store.identity?.serviceInstance ?? "", "revision": store.projection?.revision ?? -1,
            "selectedSession": selected ?? "", "selectedNotice": notice?.source == workbench.source ? (notice?.id ?? "") : "",
            "loginStatus": SMAppService.mainApp.status.rawValue, "loginWritesAllowed": canChangeLogin,
            "notificationAuthorization": notifications.authorization, "notificationWritesAllowed": canChangeNotifications,
            "notificationAuthorizationStatus": notifications.authorizationStatus.rawValue, "notificationPreference": notificationsEnabled,
            "actionMessage": integrationNote.text ?? store.error ?? "", "appActive": NSApp.isActive,
            "activationPolicy": policy, "presentWindows": windows.presentCount, "activationPolicyChanges": changes
        ]
        try? PrivateFiles.write(JSONSerialization.data(withJSONObject: state), to: userHome.appendingPathComponent("system-state.json"))
        if let command {
            validationEvent(["event": "system-test.command", "detail": command])
            if command == "quit" { NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0) }
        }
    }
    #endif
}
