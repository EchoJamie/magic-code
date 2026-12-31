import AppKit
import MagicKit
import SwiftUI
import XCTest

@MainActor final class NearbyPairingMacTests: XCTestCase {
    private func makeTempRoot() throws -> URL {
        let root = URL(fileURLWithPath: "/private/tmp")
            .appendingPathComponent("nearby-mac-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: root)
        }
        return root
    }

    func testAllowNearbyPairingDefaultPersistenceAndValidationGuard() throws {
        let root = try makeTempRoot()
        let model = AppModel(validationRoot: root)
        addTeardownBlock {
            model.nearbyPairing.stop()
        }

        XCTAssertTrue(model.allowNearbyPairing)
        XCTAssertFalse(model.nearbyPairing.active)

        model.allowNearbyPairing = false
        XCTAssertEqual(model.defaults.object(forKey: "allowNearbyPairing") as? Bool, false)
        XCTAssertFalse(model.nearbyPairing.active)

        model.allowNearbyPairing = true
        XCTAssertEqual(model.defaults.object(forKey: "allowNearbyPairing") as? Bool, true)
        model.syncNearbyPairing()
        XCTAssertFalse(model.nearbyPairing.active)

        // When phase leaves ready (listener off), advertiser stays inactive.
        model.phase = .stopped
        model.syncNearbyPairing()
        XCTAssertFalse(model.nearbyPairing.active)

        // Persisted value survives reloading from the same UserDefaults suite.
        model.allowNearbyPairing = false
        let reloaded = AppModel(validationRoot: root)
        XCTAssertFalse(reloaded.allowNearbyPairing)
        XCTAssertFalse(reloaded.nearbyPairing.active)

        reloaded.retryNearbyPairing()
        XCTAssertFalse(reloaded.nearbyPairing.active)
        XCTAssertFalse(reloaded.nearbyPairing.bonjourRegistered)
        XCTAssertFalse(reloaded.nearbyPairing.bonjourBlocked)
    }

    func testPromptWindowDoesNotChangeLongLivedWindowsActivationPolicy() {
        let windows = LongLivedWindows.shared
        let originalCurrent = windows.current
        let originalApply = windows.apply
        defer {
            windows.current = originalCurrent
            windows.apply = originalApply
        }

        var policy: NSApplication.ActivationPolicy = .accessory
        var changes: [NSApplication.ActivationPolicy] = []
        windows.current = { policy }
        windows.apply = { next in
            policy = next
            changes.append(next)
        }

        let beforeCount = windows.presentCount
        let prompt = NearbyPairingPromptWindow()
        defer { prompt.close() }

        let request = PendingNearbyPairRequest(
            deviceName: "Test iPhone",
            verificationCode: "123 456"
        )
        prompt.show(
            content: NearbyPairingApprovalCard(
                request: request,
                busy: false,
                error: nil,
                approve: {},
                reject: {}
            )
            .magicAppearance(theme: .obsidian, language: .zhHans)
        )

        XCTAssertTrue(prompt.isVisible)
        XCTAssertEqual(windows.presentCount, beforeCount)
        XCTAssertTrue(changes.isEmpty)
        XCTAssertEqual(policy, .accessory)

        prompt.close()
        XCTAssertFalse(prompt.isVisible)
        XCTAssertEqual(windows.presentCount, beforeCount)
        XCTAssertTrue(changes.isEmpty)
        XCTAssertEqual(policy, .accessory)
    }

    func testApprovalCardRendersCleanlyInBothLanguagesAndAppearances() {
        let request = PendingNearbyPairRequest(
            deviceName: "Jamie’s iPhone",
            verificationCode: "482 910"
        )

        for lang in [MagicLanguage.zhHans, .en] {
            for scheme in [ColorScheme.light, .dark] {
                for (busy, error) in [(false, String?.none), (true, "Pairing failed")] {
                    let view = NearbyPairingApprovalCard(
                        request: request,
                        busy: busy,
                        error: error,
                        approve: {},
                        reject: {}
                    )
                    .frame(width: 320)
                    .environment(\.colorScheme, scheme)
                    .magicAppearance(theme: .obsidian, language: lang)

                    let hosting = NSHostingView(rootView: view)
                    hosting.frame = NSRect(x: 0, y: 0, width: 320, height: 400)
                    hosting.layoutSubtreeIfNeeded()
                    let fit = hosting.fittingSize
                    XCTAssertGreaterThan(fit.width, 0)
                    XCTAssertGreaterThan(fit.height, 0)
                }
            }
        }
    }

    func testPromptHostViewRendersReactivelyAcrossThemesAndLanguages() throws {
        let root = try makeTempRoot()
        let model = AppModel(validationRoot: root)
        let hosting = NSHostingView(rootView: NearbyPairingPromptHostView(model: model))
        hosting.frame = NSRect(x: 0, y: 0, width: 344, height: 320)

        for theme in MagicTheme.allCases {
            for lang in [MagicLanguage.zhHans, .en] {
                for scheme in [ColorScheme.light, .dark] {
                    model.theme = theme
                    model.language = lang
                    hosting.rootView = NearbyPairingPromptHostView(model: model)
                    hosting.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
                    hosting.layoutSubtreeIfNeeded()
                    let fit = hosting.fittingSize
                    XCTAssertGreaterThan(fit.width, 0)
                    XCTAssertGreaterThan(fit.height, 0)
                }
            }
        }
    }
}
