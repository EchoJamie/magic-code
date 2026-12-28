import MagicKit
import UIKit
import UserNotifications

@MainActor final class MobilePushDeepLinkRouter: NSObject, UIApplicationDelegate, ObservableObject, UNUserNotificationCenterDelegate {
    @Published var url: URL?
    @Published private(set) var authorization: UNAuthorizationStatus = .notDetermined
    @Published private(set) var registrationFailed = false
    private weak var store: CompanionStore?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func sync(store: CompanionStore) async {
        self.store = store
        authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        registrationFailed = false
        if authorization == .authorized || authorization == .provisional {
            UIApplication.shared.registerForRemoteNotifications()
        } else if authorization == .denied {
            await register(nil)
        }
    }

    func enable(store: CompanionStore) async {
        do {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            await sync(store: store)
        } catch { store.error = error.localizedDescription }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        receiveToken(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError failure: Error) {
        receiveToken(nil)
    }

    func receiveToken(_ token: Data?) {
        registrationFailed = token == nil
        if let token {
            Task { await register(token.map { String(format: "%02x", $0) }.joined()) }
        }
    }

    private func register(_ token: String?) async {
        guard let store, store.connected else { return }
        do {
            _ = try await store.rpc(.companionPushRegister(.init(request: UUID().uuidString, token: token)))
        } catch {
            if token != nil { registrationFailed = true }
            else { store.error = error.localizedDescription }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        if let value = response.notification.request.content.userInfo["url"] as? String {
            await MainActor.run { self.url = URL(string: value) }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}
