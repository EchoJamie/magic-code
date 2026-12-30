import Foundation
import Observation

/// 一次操作的反馈。后来的操作替换旧提示，并从头计时。
@MainActor @Observable public final class TransientNotice {
    public private(set) var text: String?
    public private(set) var isError = false
    @ObservationIgnored private var expiry: Task<Void, Never>?

    public init() {}

    public func show(_ text: String, isError: Bool = false) {
        expiry?.cancel()
        self.text = text
        self.isError = isError
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(3200))
            if !Task.isCancelled { self?.text = nil }
        }
    }

    public func clear() {
        expiry?.cancel()
        text = nil
    }
}
