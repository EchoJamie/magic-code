import AVFAudio
import Accelerate
import Speech
import MagicKit

extension MobileDictation {
    private enum Event {
        case level(Float)
        case text(String)
    }

    func transcribe(into draft: MobileDraft, language: MagicLanguage) async throws {
        let locale: Locale = switch language {
        case .system: .current
        case .en: Locale(identifier: "en-US")
        case .zhHans: Locale(identifier: "zh-CN")
        }
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            throw DictationError(language("当前无法使用系统听写", "System dictation is unavailable."))
        }
        let permission = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { @Sendable status in
                continuation.resume(returning: status)
            }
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
        let (results, sink) = AsyncThrowingStream<Event, Error>.makeStream()
        Self.installTap(on: input, for: request, sink: sink)
        endAudio = {
            engine.stop()
            input.removeTap(onBus: 0)
            request.endAudio()
        }
        defer { finish() }
        try engine.start()
        started = Date()
        let recognition = recognizer.recognitionTask(with: request) { result, error in
            if let result {
                sink.yield(.text(result.bestTranscription.formattedString))
                if result.isFinal { sink.finish() }
            } else { sink.finish(throwing: error) }
        }
        defer { recognition.cancel() }
        for try await event in results {
            try Task.checkCancellation()
            switch event {
            case .text(let text): draft.transcribe(text, from: self)
            case .level(let value):
                levels.removeFirst()
                levels.append(value)
            }
        }
    }

    nonisolated private static func installTap(on input: AVAudioInputNode, for request: SFSpeechAudioBufferRecognitionRequest,
                                               sink: AsyncThrowingStream<Event, Error>.Continuation) {
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            request.append(buffer)
            if let samples = buffer.floatChannelData {
                var rms: Float = 0
                vDSP_rmsqv(samples[0], 1, &rms, vDSP_Length(buffer.frameLength))
                sink.yield(.level(min(1, sqrt(rms * 6))))
            }
        }
    }

    private struct DictationError: LocalizedError {
        var errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
