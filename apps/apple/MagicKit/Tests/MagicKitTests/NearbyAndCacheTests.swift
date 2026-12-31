import CryptoKit
import Foundation
@testable import MagicKit
import Network
import Testing

private let testNodeA = String(repeating: "a", count: 64)
private let testNodeB = String(repeating: "b", count: 64)

@MainActor
private func waitUntil(timeout: Duration = .seconds(3), _ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
        if ContinuousClock.now >= deadline {
            Issue.record("Timed out waiting for condition")
            throw CancellationError()
        }
        try await Task.sleep(for: .milliseconds(20))
    }
}

@Test func nearbyPairingCryptoMatchesSASAndRoundTripsOrDetectsTampering() throws {
    let clientKey = P256.KeyAgreement.PrivateKey()
    let serverKey = P256.KeyAgreement.PrivateKey()
    let attackerKey = P256.KeyAgreement.PrivateKey()
    let clientNonce = Data(repeating: 0x11, count: 16)
    let serverNonce = Data(repeating: 0x22, count: 16)

    let transcript = NearbyPairingCrypto.transcriptHash(
        clientPub: clientKey.publicKey.rawRepresentation,
        serverPub: serverKey.publicKey.rawRepresentation,
        clientNonce: clientNonce,
        serverNonce: serverNonce,
        nodeId: testNodeA
    )
    let clientDerived = try NearbyPairingCrypto.deriveKeys(
        myPrivateKey: clientKey,
        peerPublicKeyRaw: serverKey.publicKey.rawRepresentation,
        transcriptHash: transcript
    )
    let serverDerived = try NearbyPairingCrypto.deriveKeys(
        myPrivateKey: serverKey,
        peerPublicKeyRaw: clientKey.publicKey.rawRepresentation,
        transcriptHash: transcript
    )
    #expect(clientDerived.sasCode == serverDerived.sasCode)
    #expect(clientDerived.sasCode.count == 7)
    #expect(clientDerived.sasCode.contains(" "))

    let grant = PairGrantPayload(
        invite: CompanionInvite(nodeId: testNodeA, endpoint: "192.168.1.10:47471", token: "tok-1"),
        hostName: "Studio",
        endpoints: ["192.168.1.10:47471", "studio.local:47471"],
        serviceName: "Studio"
    )
    let sealed = try NearbyPairingCrypto.seal(grant, key: serverDerived.symmetricKey, transcriptHash: transcript)
    let opened = try NearbyPairingCrypto.open(sealed, key: clientDerived.symmetricKey, transcriptHash: transcript)
    #expect(opened == grant)

    let swappedTranscript = NearbyPairingCrypto.transcriptHash(
        clientPub: clientKey.publicKey.rawRepresentation,
        serverPub: attackerKey.publicKey.rawRepresentation,
        clientNonce: clientNonce,
        serverNonce: serverNonce,
        nodeId: testNodeA
    )
    let swappedDerived = try NearbyPairingCrypto.deriveKeys(
        myPrivateKey: clientKey,
        peerPublicKeyRaw: attackerKey.publicKey.rawRepresentation,
        transcriptHash: swappedTranscript
    )
    #expect(swappedDerived.sasCode != serverDerived.sasCode)
    #expect(throws: NearbyPairingError.cryptoFailure) {
        try NearbyPairingCrypto.open(sealed, key: swappedDerived.symmetricKey, transcriptHash: swappedTranscript)
    }
    #expect(throws: NearbyPairingError.cryptoFailure) {
        try NearbyPairingCrypto.open(sealed, key: serverDerived.symmetricKey, transcriptHash: swappedTranscript)
    }
}

@Test func nearbyPairingCryptoMatchesCrossLanguageNodeVector() throws {
    let clientPriv = try #require(Data(base64Encoded: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="))
    let serverPub = try #require(Data(base64Encoded: "HxQBRr+xslH4T03b4NTNz9d6/ZhKlSDjV5QCH4MSu57smVoIsfp3BN89zAtQqWZSY/t3Eflfn4pEnFCW5HyJKw=="))
    let clientNonce = try #require(Data(base64Encoded: "oKGio6SlpqeoqaqrrK2urw=="))
    let serverNonce = try #require(Data(base64Encoded: "sLGys7S1tre4ubq7vL2+vw=="))
    let nodeId = String(repeating: "c", count: 64)
    let clientKey = try P256.KeyAgreement.PrivateKey(rawRepresentation: clientPriv)
    let expectedClientPub = try #require(Data(base64Encoded: "UVw9brnjlrkE0/7Kf1T9zQzB6Ze/N13KUVrQpsO0A19FNr46UPMY+/mlR1kCoiFQK+8NV+CMU7LMClbxfZ+TVA=="))
    #expect(clientKey.publicKey.rawRepresentation == expectedClientPub)

    let transcript = NearbyPairingCrypto.transcriptHash(
        clientPub: clientKey.publicKey.rawRepresentation,
        serverPub: serverPub,
        clientNonce: clientNonce,
        serverNonce: serverNonce,
        nodeId: nodeId
    )
    #expect(transcript.base64EncodedString() == "e1a/uBXzU3ajOhRxDi85OjMM2gjuy0QNBkFQsnU8+uU=")
    let derived = try NearbyPairingCrypto.deriveKeys(myPrivateKey: clientKey, peerPublicKeyRaw: serverPub, transcriptHash: transcript)
    #expect(derived.sasCode == "580 005")

    let sealed = "ABEiM0RVZneImaq7QflYkTooK9JlZDu65BgtU65lKCKmlDuCjUj+L9i58hx2d4xI3q4IvicmwnpE4jlzcQfIOecJ7M34H/aE9Q+xZKJwowVDKssybw8s1BYRImVazrJsSw6U/lSSlQWLtWEgcWspbBhNh7xgo8gHGwTvz3joNEe7cv9wls3zDGdWYpO5pBH+ZFqRLqcnNV5XeSEMUwGflSFJ5eECMgXjtRK+6W7pdUlpDe7mU7y3b8BmOZ/P0bLqVwUUGnCi2ZPcC5Xgo52oagZpryoErJBj8bTQuwJttlSbl9zanKPwF55FLvybfXbjOy1v1GH7xwoe78g1OObYLtR0vcyF/Q=="
    let opened = try NearbyPairingCrypto.open(sealed, key: derived.symmetricKey, transcriptHash: transcript)
    #expect(opened == PairGrantPayload(
        invite: CompanionInvite(nodeId: nodeId, endpoint: "192.168.1.10:47471", token: "tok123"),
        hostName: "Studio",
        endpoints: ["192.168.1.10:47471"],
        serviceName: "Studio"
    ))
    let host = DiscoveredNearbyHost(
        serviceName: "Studio",
        hostName: "Studio",
        nodeId: nodeId,
        listenPort: 47471,
        protocolVersion: 2,
        endpoint: .hostPort(host: "127.0.0.1", port: 47471)
    )
    #expect(host.protocolVersion == 2)
}

@Test @MainActor func nearbyPairingLoopbackApproveRejectAndBusy() async throws {
    let advertiser = NearbyPairingAdvertiser()
    advertiser.start(nodeId: testNodeA, hostName: "Mac Studio", listenPort: 47471,
                     includePeerToPeer: false, advertiseBonjour: false)
    defer { advertiser.stop() }
    try await waitUntil { advertiser.active && advertiser.port != nil }
    let rawPort = try #require(advertiser.port)
    let port = try #require(NWEndpoint.Port(rawValue: rawPort))
    let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)

    // Approve flow
    let expectedGrant = PairGrantPayload(
        invite: CompanionInvite(nodeId: testNodeA, endpoint: "192.168.1.20:47471", token: "tok-approve"),
        hostName: "Mac Studio",
        endpoints: ["192.168.1.20:47471", "100.64.0.9:47471"],
        serviceName: "Mac Studio"
    )
    var clientChallenge: (String, String)?
    let approveTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPhone", includePeerToPeer: false
        ) { hostName, code in
            clientChallenge = (hostName, code)
        }
    }
    try await waitUntil { advertiser.pendingRequest != nil }
    let pending = try #require(advertiser.pendingRequest)
    try await waitUntil { clientChallenge != nil }
    #expect(pending.deviceName == "iPhone")
    #expect(clientChallenge?.0 == "Mac Studio")
    #expect(clientChallenge?.1 == pending.verificationCode)

    // Concurrent client must receive busy while pendingRequest is active
    do {
        _ = try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPad", includePeerToPeer: false
        ) { _, _ in }
        Issue.record("Expected concurrent pairing client to fail with busy")
    } catch let error as NearbyPairingError {
        #expect(error == .busy)
    }

    await advertiser.approve { expectedGrant }
    let receivedGrant = try await approveTask.value
    #expect(receivedGrant == expectedGrant)

    // In-flight grant keeps pendingRequest visible, ignores reject, and rejects concurrent clients as busy
    let midGrantTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPhone", includePeerToPeer: false
        ) { _, _ in }
    }
    try await waitUntil { advertiser.pendingRequest != nil }
    let midGrantPendingId = try #require(advertiser.pendingRequest?.id)
    var grantGate: CheckedContinuation<PairGrantPayload, Error>?
    let approveInFlight = Task {
        await advertiser.approve {
            try await withCheckedThrowingContinuation { continuation in
                grantGate = continuation
            }
        }
    }
    try await waitUntil { grantGate != nil }
    #expect(advertiser.pendingRequest?.id == midGrantPendingId)
    advertiser.reject(reason: "ignored-during-grant")
    #expect(advertiser.pendingRequest?.id == midGrantPendingId)
    do {
        _ = try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "MacBook", includePeerToPeer: false
        ) { _, _ in }
        Issue.record("Expected concurrent client during grant issuance to fail with busy")
    } catch let error as NearbyPairingError {
        #expect(error == .busy)
    }
    grantGate?.resume(returning: expectedGrant)
    await approveInFlight.value
    #expect(try await midGrantTask.value == expectedGrant)
    #expect(advertiser.pendingRequest == nil)

    // Reject flow
    let rejectTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPhone", includePeerToPeer: false
        ) { _, _ in }
    }
    try await waitUntil { advertiser.pendingRequest != nil }
    advertiser.reject(reason: "not now")
    do {
        _ = try await rejectTask.value
        Issue.record("Expected rejected pairing client to throw")
    } catch let error as NearbyPairingError {
        #expect(error == .rejected("not now"))
    }
}

@Test @MainActor func nearbyPairingClientCancelMidVerificationClearsPendingRequest() async throws {
    let advertiser = NearbyPairingAdvertiser()
    advertiser.start(nodeId: testNodeA, hostName: "Mac Studio", listenPort: 47471,
                     includePeerToPeer: false, advertiseBonjour: false)
    defer { advertiser.stop() }
    try await waitUntil { advertiser.active && advertiser.port != nil }
    let rawPort = try #require(advertiser.port)
    let port = try #require(NWEndpoint.Port(rawValue: rawPort))
    let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)

    var challenged = false
    let cancelledTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPhone", includePeerToPeer: false
        ) { _, _ in
            challenged = true
        }
    }
    try await waitUntil { advertiser.pendingRequest != nil && challenged }
    cancelledTask.cancel()
    _ = try? await cancelledTask.value

    try await waitUntil(timeout: .seconds(1)) { advertiser.pendingRequest == nil }

    let expectedGrant = PairGrantPayload(
        invite: CompanionInvite(nodeId: testNodeA, endpoint: "192.168.1.20:47471", token: "tok-after-cancel"),
        hostName: "Mac Studio",
        endpoints: ["192.168.1.20:47471"],
        serviceName: "Mac Studio"
    )
    let nextTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPad", includePeerToPeer: false
        ) { _, _ in }
    }
    try await waitUntil { advertiser.pendingRequest?.deviceName == "iPad" }
    await advertiser.approve { expectedGrant }
    #expect(try await nextTask.value == expectedGrant)
}

@Test @MainActor func nearbyPairingStalledClientHitsHandshakeTimeoutAndUnblocksNext() async throws {
    let advertiser = NearbyPairingAdvertiser()
    advertiser.start(nodeId: testNodeA, hostName: "Mac Studio", listenPort: 47471,
                     includePeerToPeer: false, advertiseBonjour: false,
                     handshakeTimeout: .milliseconds(150))
    defer { advertiser.stop() }
    try await waitUntil { advertiser.active && advertiser.port != nil }
    let rawPort = try #require(advertiser.port)
    let port = try #require(NWEndpoint.Port(rawValue: rawPort))
    let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)

    let stalled = NWConnection(to: endpoint, using: .tcp)
    stalled.start(queue: DispatchQueue(label: "com.magiccode.test-stalled"))
    defer { stalled.cancel() }

    // Wait past handshake timeout so the 0-byte stalled connection is evicted.
    try await Task.sleep(for: .milliseconds(350))

    let expectedGrant = PairGrantPayload(
        invite: CompanionInvite(nodeId: testNodeA, endpoint: "192.168.1.20:47471", token: "tok-after-stall"),
        hostName: "Mac Studio",
        endpoints: ["192.168.1.20:47471"],
        serviceName: "Mac Studio"
    )
    let nextTask = Task {
        try await NearbyPairingClient.requestPairing(
            to: endpoint, expectedNodeId: testNodeA, deviceName: "iPhone", includePeerToPeer: false
        ) { _, _ in }
    }
    try await waitUntil { advertiser.pendingRequest?.deviceName == "iPhone" }
    await advertiser.approve { expectedGrant }
    #expect(try await nextTask.value == expectedGrant)
}

@Test func pairedEngineCatalogUpsertSwitchMergeRemoveAndMigration() {
    let legacy = CompanionInvite(nodeId: testNodeA, endpoint: "100.64.0.2:47471", token: "tok-a")
    var catalog = PairedEngineCatalog.migrated(from: legacy)
    #expect(catalog.activeNodeId == testNodeA)
    #expect(catalog.engines.count == 1)
    #expect(catalog.engines[0].name == "100.64.0.2")

    // Upsert same node with new LAN endpoint preserves Tailscale fallback
    catalog.upsert(PairedEngine(
        nodeId: testNodeA, name: "Studio", token: "tok-a2",
        endpoint: "192.168.1.50:47471",
        fallbackEndpoints: ["studio.local:47471", "192.168.1.50:47471"],
        serviceName: "Studio-LAN",
        lastConnectedAt: 100
    ))
    #expect(catalog.engines.count == 1)
    #expect(catalog.engines[0].endpoint == "192.168.1.50:47471")
    #expect(catalog.engines[0].fallbackEndpoints == ["studio.local:47471", "100.64.0.2:47471"])
    #expect(catalog.engines[0].candidateEndpoints == ["192.168.1.50:47471", "studio.local:47471", "100.64.0.2:47471"])

    // Upsert second engine preserves first and switches active
    let second = PairedEngine(nodeId: testNodeB, name: "Mini", token: "tok-b", endpoint: "192.168.1.60:47471")
    catalog.upsert(second, makeActive: false)
    #expect(catalog.activeNodeId == testNodeA)
    #expect(catalog.engines.count == 2)
    catalog.setActive("missing")
    #expect(catalog.activeNodeId == testNodeA)
    catalog.setActive(testNodeB)
    #expect(catalog.activeNodeId == testNodeB)

    // Promote fallback preserves prior primary
    catalog.updateEndpoint(nodeId: testNodeA, primary: "100.64.0.2:47471",
                           additionalFallbacks: ["10.0.0.5:47471"], connectedAt: 250)
    #expect(catalog.engines[0].endpoint == "100.64.0.2:47471")
    #expect(catalog.engines[0].fallbackEndpoints == ["192.168.1.50:47471", "studio.local:47471", "10.0.0.5:47471"])
    #expect(catalog.engines[0].lastConnectedAt == 250)

    // Removing active falls back to remaining engine
    catalog.remove(nodeId: testNodeB)
    #expect(catalog.activeNodeId == testNodeA)
    #expect(catalog.engines.map(\.nodeId) == [testNodeA])

    // Fallback endpoint cap keeps durable (.local + Tailscale CGNAT) and evicts excess LAN IPs
    let capped = PairedEngine(
        nodeId: testNodeA,
        name: "Studio",
        token: "tok-cap",
        endpoint: "192.168.1.99:47471",
        fallbackEndpoints: [
            "192.168.1.10:47471",
            "192.168.1.11:47471",
            "192.168.1.12:47471",
            "192.168.1.13:47471",
            "studio.local:47471",
            "100.88.1.2:47471",
            "192.168.1.14:47471"
        ]
    )
    #expect(capped.fallbackEndpoints.count == PairedEngine.maxFallbackEndpoints)
    #expect(capped.fallbackEndpoints == [
        "studio.local:47471",
        "100.88.1.2:47471",
        "192.168.1.10:47471",
        "192.168.1.11:47471",
        "192.168.1.12:47471"
    ])
}

@Test func localAddressCollectorRanksDeduplicatesAndFilters() {
    let interfaces = [
        NetworkInterfaceAddress(name: "lo0", address: "127.0.0.1"),
        NetworkInterfaceAddress(name: "en0", address: "169.254.12.3"),
        NetworkInterfaceAddress(name: "bridge0", address: "198.51.100.7"),
        NetworkInterfaceAddress(name: "utun4", address: "100.101.202.3"),
        NetworkInterfaceAddress(name: "en1", address: "10.0.0.8"),
        NetworkInterfaceAddress(name: "en0", address: "192.168.1.15"),
        NetworkInterfaceAddress(name: "en0", address: "192.168.1.15"),
        NetworkInterfaceAddress(name: "utun3", address: "100.64.0.1")
    ]
    let ranked = LocalAddressCollector.rankEndpoints(interfaces: interfaces, localHostName: "Mac-Studio.", port: 47471)
    #expect(ranked == [
        "10.0.0.8:47471",
        "192.168.1.15:47471",
        "Mac-Studio.local:47471",
        "100.101.202.3:47471",
        "100.64.0.1:47471",
        "198.51.100.7:47471"
    ])
    #expect(LocalAddressCollector.rankEndpoints(interfaces: interfaces, localHostName: "192.168.1.15", port: 47471)
        .contains("192.168.1.15.local:47471") == false)
    let fqdnRanked = LocalAddressCollector.rankEndpoints(interfaces: [], localHostName: "Mac-Studio.corp.example.com", port: 47471)
    #expect(fqdnRanked == ["Mac-Studio.local:47471"])
    #expect(LocalAddressCollector.rankEndpoints(interfaces: interfaces, localHostName: "localhost", port: 0).isEmpty)
}

@Test func bonjourEndpointStringFormatsAndSkipsLinkLocalIPv6() throws {
    let port = try #require(NWEndpoint.Port(rawValue: 47471))
    let v4 = NWEndpoint.hostPort(host: .ipv4(try #require(IPv4Address("192.168.1.42"))), port: port)
    #expect(BonjourEngineResolver.endpointString(from: v4) == "192.168.1.42:47471")

    for skippedV4 in ["169.254.185.44", "127.0.0.1", "0.0.0.0"] {
        let ep = NWEndpoint.hostPort(host: .ipv4(try #require(IPv4Address(skippedV4))), port: port)
        #expect(BonjourEngineResolver.endpointString(from: ep) == nil)
    }

    let globalV6 = NWEndpoint.hostPort(host: .ipv6(try #require(IPv6Address("2001:db8::1"))), port: port)
    #expect(BonjourEngineResolver.endpointString(from: globalV6) == "[2001:db8::1]:47471")

    for skippedV6 in ["fe80::1", "::1", "::"] {
        let ep = NWEndpoint.hostPort(host: .ipv6(try #require(IPv6Address(skippedV6))), port: port)
        #expect(BonjourEngineResolver.endpointString(from: ep) == nil)
    }

    let named = NWEndpoint.hostPort(host: .name("studio.local.", nil), port: port)
    #expect(BonjourEngineResolver.endpointString(from: named) == "studio.local:47471")
}

@Test @MainActor func nearbyBonjourStatusDefaultsAndResetsOnStop() async throws {
    let advertiser = NearbyPairingAdvertiser()
    advertiser.start(
        nodeId: testNodeA,
        hostName: "TestMac",
        listenPort: 47471,
        includePeerToPeer: false,
        advertiseBonjour: false,
        bonjourRegistrationTimeout: .milliseconds(50)
    )
    try await Task.sleep(for: .milliseconds(120))
    #expect(advertiser.bonjourRegistered == false)
    #expect(advertiser.bonjourBlocked == false)
    advertiser.stop()
    #expect(advertiser.active == false)
    #expect(advertiser.bonjourRegistered == false)
    #expect(advertiser.bonjourBlocked == false)

    let browser = NearbyPairingBrowser()
    #expect(browser.localNetworkDenied == false)
    #expect(browser.browseError == nil)
    browser.stop()
    #expect(browser.localNetworkDenied == false)
    #expect(browser.browseError == nil)
}

@Test @MainActor func offlineCacheStoreRoundTripLRURemoveAndHydration() async throws {
    let root = FileManager.default.temporaryDirectory.appending(path: "magic-cache-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let cache = OfflineCacheStore(root: root, maxEntriesPerGateway: 2)

    let session = NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                id: "s1", title: "Alpha", at: 10, state: .idle)
    let workspace = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeId: testNodeA, nodeName: "Mac")
    let schedule = CompanionSchedule(id: "plan-1", title: "Daily", workspace: "/app", prompt: "Check",
                                     trigger: .interval(.init(everyMs: 60_000)), status: .active,
                                     consecutiveFailures: 0, nextRunAt: 20, lastRunAt: nil,
                                     lastRunOutcome: nil, lastRunSummary: nil, createdAt: 1, updatedAt: 2,
                                     nodeId: testNodeA, nodeName: "Mac")
    let report = CompanionReport(id: "r1", scheduleId: "plan-1", sessionId: "s1", scheduledFor: 1,
                                 startedAt: 1, endedAt: 2, outcome: .succeeded, summary: "ok", error: nil,
                                 inboxStatus: .unread, promotedAt: nil, nodeId: testNodeA, nodeName: "Mac",
                                 title: "Daily", workspace: "/app")
    let peer = ClusterPeerStatus(nodeId: testNodeB, name: "Mini", paired: true, state: .online, enabled: true)

    await cache.saveSnapshot(CachedGatewaySnapshot(
        sessions: [session], workspaces: [workspace], schedules: [schedule],
        unreadReports: [report], archivedReports: [], peers: [peer]
    ), gateway: testNodeA)
    let loadedSnapshot = try #require(await cache.loadSnapshot(gateway: testNodeA))
    #expect(loadedSnapshot.sessions == [session])
    #expect(loadedSnapshot.workspaces == [workspace])
    #expect(loadedSnapshot.schedules == [schedule])
    #expect(loadedSnapshot.unreadReports == [report])
    #expect(loadedSnapshot.peers == [peer])

    // Transcript roundtrip and LRU cap (max 2)
    let entry = RichEntry(id: 1, kind: .assistant, blocks: [.prose(.init(spans: [.init(text: "hello")]))])
    await cache.saveTranscript(CachedTranscript(rows: [entry], before: nil, note: "n1", modelChoice: .spell),
                               gateway: testNodeA, session: "s1", nodeId: testNodeA)
    try await Task.sleep(for: .milliseconds(30))
    await cache.saveTranscript(CachedTranscript(rows: [entry]), gateway: testNodeA, session: "s2", nodeId: testNodeA)
    try await Task.sleep(for: .milliseconds(30))
    // Touch s1 so s2 becomes oldest
    let hydratedEntry = try #require(await cache.loadTranscript(gateway: testNodeA, session: "s1", nodeId: testNodeA))
    #expect(hydratedEntry.modelChoice == .spell)
    try await Task.sleep(for: .milliseconds(30))
    await cache.saveTranscript(CachedTranscript(rows: [entry]), gateway: testNodeA, session: "s3", nodeId: testNodeA)
    #expect(await cache.loadTranscript(gateway: testNodeA, session: "s1", nodeId: testNodeA) != nil)
    #expect(await cache.loadTranscript(gateway: testNodeA, session: "s2", nodeId: testNodeA) == nil)
    #expect(await cache.loadTranscript(gateway: testNodeA, session: "s3", nodeId: testNodeA) != nil)

    // Report body & schedule runs roundtrip
    let blocks: [RichBlock] = [.prose(.init(spans: [.init(text: "report body")]))]
    await cache.saveReportBody(CachedReportBody(blocks: blocks), gateway: testNodeA, runId: "r1", nodeId: testNodeA)
    #expect(await cache.loadReportBody(gateway: testNodeA, runId: "r1", nodeId: testNodeA)?.blocks == blocks)
    await cache.saveScheduleRuns([report], gateway: testNodeA, scheduleId: "plan-1", nodeId: testNodeA)
    #expect(await cache.loadScheduleRuns(gateway: testNodeA, scheduleId: "plan-1", nodeId: testNodeA) == [report])

    // CompanionStore + TranscriptHistory + ScheduleHistory offline hydration
    let store = CompanionStore()
    store.offlineCache = cache
    await store.hydrateOfflineCache(for: testNodeA)
    #expect(store.sessions == [session])
    #expect(store.workspaces == [workspace])
    #expect(store.schedules == [schedule])
    #expect(store.cachedPeers == [peer])

    let history = TranscriptHistory()
    await history.hydrate(store: store, session: "s1", nodeId: testNodeA)
    #expect(history.loaded)
    #expect(history.hydratedFromCache)
    #expect(history.rows == [entry])
    #expect(history.modelChoice == .spell)

    let scheduleHistory = ScheduleHistory()
    await scheduleHistory.hydrate(store, plan: schedule)
    #expect(scheduleHistory.rows == [report])

    #if os(iOS)
    let reportContent = ReportContent()
    await reportContent.read(store: store, report: report, nodeId: testNodeA)
    #expect(reportContent.loaded)
    #expect(reportContent.hasCachedBody)
    #expect(reportContent.blocks == blocks)
    #endif

    // File permissions must be 0o600
    let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])
    var fileCount = 0
    while let url = enumerator?.nextObject() as? URL {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey])
        guard values.isRegularFile == true else { continue }
        fileCount += 1
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(perms == 0o600)
    }
    #expect(fileCount > 0)

    // removeGateway deletes all cached entries for that gateway
    await cache.removeGateway(testNodeA)
    #expect(await cache.loadSnapshot(gateway: testNodeA) == nil)
    #expect(await cache.loadTranscript(gateway: testNodeA, session: "s1", nodeId: testNodeA) == nil)
    #expect(await cache.loadReportBody(gateway: testNodeA, runId: "r1", nodeId: testNodeA) == nil)
    #expect(await cache.loadScheduleRuns(gateway: testNodeA, scheduleId: "plan-1", nodeId: testNodeA) == nil)
}
