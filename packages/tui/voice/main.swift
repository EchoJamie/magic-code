// magic-voice —— 录音或本地转写
//
// 一条进程只做一件事：用系统识别器转写，或只在本机录制 WAV。
// 外壳那头（`packages/tui/src/voice.ts`）只读 stdout 的行。
//
// 事件（一行一个 JSON 对象）：
//   {"type":"started"}                       采音已起
//   {"type":"silence"}                       静音判到，正在收尾
//   {"type":"recorded", ...}                WAV 已完整写入并关闭
//   {"type":"final","text":"..."}             最终文字（唯一带正文的一条）
//   {"type":"error","code":"...","message"?}  失败
//
// 用法：
//   magic-voice                     从麦克风录一句
//   magic-voice --record <wavPath>  只采音，不调用系统语音识别
//   magic-voice --file <path>       转写一个音频文件（自测用，不开麦克风）
//   magic-voice --silence 1200      静音判停的毫秒数
//   magic-voice --max 60            最长录音秒数
//
// 端侧优先：`requiresOnDeviceRecognition = true`，不走网络。
// 授权：麦克风与语音识别两项都归**跑这条命令的终端 App**（系统弹窗里显示的是它），
// 本程序不自己记权限，也不提供开关。

import Foundation
import AVFoundation
import Speech
import CoreGraphics

func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

/// 等一个**会由主队列/回调**兑现的条件——不能用信号量硬等：
/// 授权回调与识别结果都要靠 RunLoop 派发，主线程一停就永远等不到。
func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  while Date() < deadline {
    if condition() { return true }
    _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
  }
  return condition()
}

func fail(_ code: String, _ message: String? = nil) -> Never {
  var object: [String: Any] = ["type": "error", "code": code]
  if let message { object["message"] = message }
  emit(object)
  exit(1)
}

// —— 参数 ——
var filePath: String?
var recordPath: String?
var listenMode = false
var silenceMs = 1200
var maxSeconds = 60.0
var arguments = CommandLine.arguments.dropFirst()
func value() -> String {
  guard let arg = arguments.popFirst(), !arg.isEmpty, !arg.hasPrefix("--") else { fail("invalid-args") }
  return arg
}
while let argument = arguments.popFirst() {
  switch argument {
  case "--file", "--record", "--listen":
    guard filePath == nil, recordPath == nil, !listenMode else { fail("invalid-args") }
    if argument == "--file" { filePath = value() }
    else if argument == "--listen" { listenMode = true }
    else { recordPath = value() }
  case "--silence":
    guard let ms = Int(value()), ms > 0 else { fail("invalid-args") }
    silenceMs = ms
  case "--max":
    guard let seconds = Double(value()), seconds.isFinite, seconds > 0 else { fail("invalid-args") }
    maxSeconds = seconds
  default: fail("invalid-args")
  }
}

// —— 只听按键 ——
// 右 ⌥ 单独按下再松开＝一次；中途按了别的键、或同时带别的修饰键就不算。
// 实现在 `Hotkey.swift`（listen-only 的 event tap，只看不改、不吞键、不记录内容）。
if listenMode {
  // 两次上报：`down` 是按下、`up` 是松开且整次干净——外壳拿这两半配对，
  // 认「同一个窗口里按下又松开」才算一次轻点（见 `focus.ts`）。
  hotkeyHandler = { phase in emit(["type": "hotkey", "phase": phase]) }
  guard startHotkeyListener() else { fail("input-monitoring") }
  emit(["type": "listening"])
  // 外壳退订 => stdin 关掉 => 收摊。
  DispatchQueue.global().async {
    while true {
      guard let line = readLine(strippingNewline: false) else { exit(0) }
      _ = line
    }
  }
  CFRunLoopRun()
  exit(0)
}

// —— 授权 ——
func authorizedRecognizer() -> SFSpeechRecognizer {
  var status = SFSpeechRecognizer.authorizationStatus()
  if status == .notDetermined {
    var answered = false
    SFSpeechRecognizer.requestAuthorization { _ in answered = true }
    if !waitUntil(timeout: 120, { answered }) { fail("auth-timeout") }
    status = SFSpeechRecognizer.authorizationStatus()
  }
  switch status {
  case .authorized: break
  case .denied: fail("denied")
  case .restricted: fail("restricted")
  default: fail("not-authorized")
  }

  guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) else {
    fail("locale-unavailable")
  }
  guard recognizer.supportsOnDeviceRecognition else { fail("on-device-unavailable") }
  return recognizer
}

// —— 转写一个文件（自测那条路，不开麦克风）——
if let path = filePath {
  let recognizer = authorizedRecognizer()
  let request = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: path))
  request.requiresOnDeviceRecognition = true
  request.addsPunctuation = true
  var settled = false
  _ = recognizer.recognitionTask(with: request) { result, error in
    if settled { return }
    if let error {
      settled = true
      emit(["type": "error", "code": "recognize", "message": String(describing: error)])
      return
    }
    if let result, result.isFinal {
      settled = true
      emit(["type": "final", "text": result.bestTranscription.formattedString])
    }
  }
  if !waitUntil(timeout: 120, { settled }) { fail("timeout") }
  exit(0)
}

// 只采音时不创建语音识别器，也不申请听写权限。
func authorizeMicrophone() {
  if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
    var answered = false
    AVCaptureDevice.requestAccess(for: .audio) { _ in DispatchQueue.main.async { answered = true } }
    if !waitUntil(timeout: 120, { answered }) { fail("auth-timeout") }
  }
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: break
  case .restricted: fail("restricted")
  default: fail("mic-denied")
  }
}

/// 音频回调只交付独立副本。重采样、写盘与最后的 WAV 头回填在同一队列完成。
final class WaveWriter {
  private let queue = DispatchQueue(label: "magic.voice.writer")
  private var audioFile: AVAudioFile?
  private let converter: AVAudioConverter
  private(set) var peakRms: Float = 0
  private(set) var writtenFrames: Int64 = 0
  private(set) var failed = false

  init(path: String, format: AVAudioFormat) throws {
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
    ]
    let file = try AVAudioFile(forWriting: URL(fileURLWithPath: path), settings: settings)
    guard chmod(path, 0o600) == 0,
          let converter = AVAudioConverter(from: format, to: file.processingFormat) else {
      throw CocoaError(.fileWriteUnknown)
    }
    self.converter = converter
    audioFile = file
  }

  func append(_ buffer: AVAudioPCMBuffer) {
    let copy = buffer.copy() as! AVAudioPCMBuffer
    queue.async { self.convert(copy) }
  }

  // 每个输入只供应一次。停止时用 endOfStream 冲刷重采样器中剩余的尾帧。
  private func convert(_ input: AVAudioPCMBuffer?) {
    guard let audioFile, !failed else { return }
    var supplied = false
    do {
      guard let out = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: 4096) else {
        throw CocoaError(.fileWriteUnknown)
      }
      while true {
        let status = converter.convert(to: out, error: nil) { _, state in
          guard let input else { state.pointee = .endOfStream; return nil }
          if supplied { state.pointee = .noDataNow; return nil }
          supplied = true
          state.pointee = .haveData
          return input
        }
        if status == .error { throw CocoaError(.fileWriteUnknown) }
        if out.frameLength > 0 {
          try audioFile.write(from: out)
          writtenFrames += Int64(out.frameLength)
          peakRms = max(peakRms, rms(out))
        }
        if status != .haveData || out.frameLength == 0 { return }
      }
    } catch {
      failed = true
      DispatchQueue.main.async { finish("error") }
    }
  }

  func close(flush: Bool) {
    queue.sync {
      if flush { convert(nil) }
      audioFile = nil
    }
  }
}

func rms(_ buffer: AVAudioPCMBuffer) -> Float {
  guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
  var sum: Float = 0
  for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
  return sqrt(sum / Float(buffer.frameLength))
}

let recognizer = recordPath == nil ? authorizedRecognizer() : nil
if recordPath != nil { authorizeMicrophone() }

let engine = AVAudioEngine()
let input = engine.inputNode
let format = input.inputFormat(forBus: 0)
guard format.sampleRate > 0, format.channelCount > 0 else { fail("no-input-device") }

var request: SFSpeechAudioBufferRecognitionRequest?
var task: SFSpeechRecognitionTask?
var writer: WaveWriter?
var lastVoiceAt: Date?
var finished = false
var lastText = ""

@Sendable func stopCapture() {
  finished = true
  input.removeTap(onBus: 0)
  engine.stop()
}

@Sendable func discardRecording() {
  writer?.close(flush: false)
  if let path = recordPath { try? FileManager.default.removeItem(atPath: path) }
}

func cancelAndExit() {
  if !finished { stopCapture() }
  discardRecording()
  exit(0)
}

func finish(_ reason: String) {
  guard !finished else { return }
  stopCapture()
  emit(["type": "silence"])
  if let writer, let path = recordPath {
    writer.close(flush: true)
    if writer.failed { discardRecording(); fail("record") }
    emit(["type": "recorded", "path": path, "durationMs": writer.writtenFrames / 16,
          "writtenFrames": writer.writtenFrames, "peakRms": writer.peakRms, "stopReason": reason])
    exit(0)
  }
  request?.endAudio()
  // 等不到最终识别结果时沿用最后一条部分结果。
  DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
    emit(["type": "final", "text": lastText])
    exit(0)
  }
}

// 从建文件前开始接管信号。信号处理本身不调用 Swift 或音频 API。
let signals = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
  source.setEventHandler { cancelAndExit() }
  source.resume()
  return source
}

if let path = recordPath {
  umask(0o077)
  let descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
  guard descriptor >= 0 else { fail("record") }
  close(descriptor)
  do { writer = try WaveWriter(path: path, format: format) }
  catch { discardRecording(); fail("record") }
} else if let recognizer {
  let speech = SFSpeechAudioBufferRecognitionRequest()
  speech.requiresOnDeviceRecognition = true
  speech.shouldReportPartialResults = true
  speech.addsPunctuation = true
  request = speech
  task = recognizer.recognitionTask(with: speech) { result, error in
    if let result {
      lastText = result.bestTranscription.formattedString
      if result.isFinal {
        emit(["type": "final", "text": lastText])
        exit(0)
      }
    }
    if let error, !finished { fail("recognize", String(describing: error)) }
  }
}

input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
  writer?.append(buffer)
  request?.append(buffer)
  let now = Date()
  if rms(buffer) > 0.01 {
    lastVoiceAt = now
  } else if let lastVoiceAt, now.timeIntervalSince(lastVoiceAt) * 1000 >= Double(silenceMs) {
    DispatchQueue.main.async { finish("silence") }
  }
}

do {
  engine.prepare()
  try engine.start()
} catch {
  stopCapture()
  discardRecording()
  fail("audio-start", String(describing: error))
}
emit(["type": "started"])
DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds) { finish("max") }

if isatty(STDIN_FILENO) == 0 {
  DispatchQueue.global().async {
    while let line = readLine() {
      if line.trimmingCharacters(in: .whitespacesAndNewlines) == "stop" {
        DispatchQueue.main.async { finish("manual") }
      }
    }
    DispatchQueue.main.async { cancelAndExit() }
  }
}
dispatchMain()
