import AVFAudio
import Speech
import MagicKit

@MainActor
enum MobileDictation {
    static func transcribe(into draft: MobileDraft, language: MagicLanguage) async throws {
        let locale: Locale = switch language {
        case .system: .current
        case .en: Locale(identifier: "en-US")
        case .zhHans: Locale(identifier: "zh-CN")
        }
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            throw DictationError(language("当前无法使用系统听写", "System dictation is unavailable."))
        }
        let permission = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard permission == .authorized, await AVAudioApplication.requestRecordPermission() else {
            throw DictationError(language("请在系统设置中允许语音识别和麦克风访问。", "Allow Speech Recognition and Microphone access in Settings."))
        }
        try Task.checkCancellation()
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        defer { try? audio.setActive(false, options: .notifyOthersOnDeactivation) }

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.addsPunctuation = true
        installTap(on: input, for: request)
        defer {
            engine.stop()
            input.removeTap(onBus: 0)
            request.endAudio()
        }
        try engine.start()
        let (results, sink) = AsyncThrowingStream<String, Error>.makeStream()
        let recognition = recognizer.recognitionTask(with: request) { result, error in
            if let result {
                sink.yield(result.bestTranscription.formattedString)
                if result.isFinal { sink.finish() }
            } else { sink.finish(throwing: error) }
        }
        defer { recognition.cancel() }
        let prefix = draft.text
        for try await text in results { draft.text = prefix + text }
    }

    nonisolated private static func installTap(on input: AVAudioInputNode, for request: SFSpeechAudioBufferRecognitionRequest) {
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in request.append(buffer) }
    }

    private struct DictationError: LocalizedError {
        var errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
