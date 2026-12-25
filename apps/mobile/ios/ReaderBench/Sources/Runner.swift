#if !DEBUG
#error("Reader Bench requires Debug.")
#endif

import Combine
import LiteRTLM
import UIKit

struct Sample {
    let name: String
    let system: String
    let user: String
    let schema: [String: Any]

    static func load() throws -> [Sample] {
        guard let url = Bundle.main.url(forResource: "fixtures", withExtension: "json"),
              let root = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? Fields,
              let samples = root["samples"] as? [Fields] else { throw BenchError("Cannot read fixtures.json.") }
        return try samples.map { item in
            guard let name = item["name"] as? String, let system = item["system"] as? String,
                  let user = item["user"] as? String, let schema = item["schema"] as? Fields
            else { throw BenchError("Invalid fixture.") }
            return Sample(name: name, system: system, user: user, schema: schema)
        }
    }
}

struct BenchError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

struct Options {
    let backend: Backend
    let reps: Int
    let skipGate: Bool
    let maxTokens: Int
    let samples: [Sample]

    init() throws {
        let args = ProcessInfo.processInfo.arguments
        func value(_ key: String, _ fallback: String) -> String {
            guard let index = args.firstIndex(of: "--bench-" + key) else { return fallback }
            return args.dropFirst(index + 1).first ?? ""
        }
        guard let backend = Backend(rawValue: value("backend", "gpu")),
              let reps = Int(value("reps", "3")), reps > 0 else { throw BenchError("Invalid backend or repetition count.") }
        guard let maxTokens = Int32(value("max-tokens", "16384")), maxTokens > 0 else {
            throw BenchError("Enter a positive token limit.")
        }
        self.maxTokens = Int(maxTokens)
        skipGate = args.contains("--bench-skip-gate")
        self.backend = backend
        self.reps = reps
        let all = try Sample.load()
        let names = Set(value("samples", all.map(\.name).joined(separator: ",")).components(separatedBy: ","))
        samples = all.filter { names.contains($0.name) }
        guard !samples.isEmpty, samples.count == names.count else { throw BenchError("Unknown sample.") }
    }
}

@MainActor
final class Runner: ObservableObject {
    @Published var step = "Ready"
    @Published var running = false
    @Published var results = [Summary]()
    private let journal = Journal(directory: .documentsDirectory)
    private let process = ProcessInfo.processInfo
    private let device = UIDevice.current
    private static var measuredModel = false
    private var enteredBackground = false

    func launch() async {
        device.isBatteryMonitoringEnabled = true
        do {
            try journal.recover()
            if process.arguments.contains("--bench-autorun") { await start() }
        } catch { step = error.localizedDescription }
    }

    func start() async {
        guard !running else { return }
        running = true
        results.removeAll()
        UIApplication.shared.isIdleTimerDisabled = true
        defer {
            UIApplication.shared.isIdleTimerDisabled = false
            running = false
        }
        do {
            try journal.recover()
            let options = try Options()
            let models = try FileManager.default.contentsOfDirectory(
                at: journal.directory, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]
            ).filter {
                try $0.pathExtension == "litertlm" && $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true
            }.sorted { $0.lastPathComponent < $1.lastPathComponent }
            guard !models.isEmpty else { throw BenchError("Copy a .litertlm file to Documents.") }
            ExperimentalFlags.optIntoExperimentalAPIs()
            ExperimentalFlags.enableBenchmark = true
            let run = UUID().uuidString
            for model in models {
                if !options.skipGate { try await checkStartConditions() }
                var fields = try metadata(model, run, options)
                fields["reps"] = options.reps
                fields["samples"] = options.samples.map(\.name)
                fields["firstInProcess"] = !Self.measuredModel && options.backend == .gpu
                try journal.append("run", fields)
                Self.measuredModel = true
                try await measure(model, options, fields, fp32: false)
            }
            if options.samples.contains(where: { $0.name == "sample-2024" }) {
                for model in models {
                    var fields = try metadata(model, run, options)
                    fields["precision"] = "FP32"
                    fields["firstInProcess"] = false
                    try await measure(model, options, fields, fp32: true)
                }
            }
            step = "Complete"
        } catch { step = error.localizedDescription }
    }

    private func checkStartConditions() async throws {
        #if !targetEnvironment(simulator)
        let deadline = ContinuousClock.now + .seconds(900)
        for _ in 0..<20 {
            if device.batteryState != .unknown { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        while true {
            guard device.batteryState == .unplugged else {
                throw BenchError("Unplug the phone, then tap Start.")
            }
            guard !process.isLowPowerModeEnabled else {
                throw BenchError("Turn off Low Power Mode, then tap Start.")
            }
            if process.thermalState == .nominal { return }
            guard ContinuousClock.now < deadline else {
                throw BenchError("Let the phone cool, then tap Start.")
            }
            step = "Waiting for nominal temperature"
            try await Task.sleep(until: min(ContinuousClock.now + .seconds(1), deadline), clock: .continuous)
        }
        #endif
    }

    private func metadata(_ url: URL, _ id: String, _ options: Options) throws -> Fields {
        var size = 0
        sysctlbyname("hw.machine", nil, &size, nil, 0)
        var machine = [CChar](repeating: 0, count: max(size, 1))
        sysctlbyname("hw.machine", &machine, &size, nil, 0)
        #if targetEnvironment(simulator)
        let simulator = true
        #else
        let simulator = false
        #endif
        guard let bytes = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
            throw BenchError("Cannot read model size.")
        }
        return ["model": url.lastPathComponent, "modelBytes": bytes, "runId": id,
                "hw.machine": String(cString: machine), "simulator": simulator, "ios": device.systemVersion,
                "skipGate": options.skipGate, "configMaxTokens": options.maxTokens,
                "backend": options.backend.rawValue, "precision": options.backend == .gpu ? "FP16" : "CPU default"]
    }

    private func begin(_ event: String, _ record: inout Fields) throws -> MemorySampler {
        let id = UUID().uuidString
        record["readId"] = id
        let sampler = MemorySampler(journal, id: id)
        do {
            try journal.append(event, record)
            return sampler
        } catch {
            _ = sampler.finish()
            throw error
        }
    }

    private func measure(_ url: URL, _ options: Options, _ fields: Fields, fp32: Bool) async throws {
        let label = url.deletingPathExtension().lastPathComponent + " " + (fields["precision"] as? String ?? "")
        step = "Loading " + label
        var load = fields
        let name = url.lastPathComponent
        load["cacheExisted"] = try FileManager.default.contentsOfDirectory(
            at: url.deletingLastPathComponent(), includingPropertiesForKeys: [.isRegularFileKey]
        ).contains { file in
            let candidate = file.lastPathComponent
            guard candidate.hasPrefix(name), candidate.count > name.count else { return false }
            return try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true
        }
        let sampler = try begin("loadStart", &load)
        let start = process.systemUptime
        var initialized: Engine?
        do {
            let config = try EngineConfig(modelPath: url.path, backend: options.backend,
                                          maxNumTokens: options.maxTokens, activationDataType: fp32 ? .float32 : nil)
            let engine = Engine(engineConfig: config)
            try await engine.initialize()
            initialized = engine
        } catch {
            load["error"] = error.localizedDescription
        }
        load["wallSeconds"] = process.systemUptime - start
        load.merge(sampler.finish()) { old, _ in old }
        try journal.append("load", load)
        if let issue = load["error"] as? String {
            results.append(Summary(model: label, sample: "Load", issue: issue))
        }
        guard let engine = initialized else { return }
        for sample in options.samples where !fp32 || sample.name == "sample-2024" {
            results.append(Summary(model: label, sample: sample.name))
            for rep in 1...(fp32 ? 1 : options.reps) {
                step = "\(label) · \(sample.name) · \(rep)"
                try await read(engine, sample, rep, fields, maxTokens: options.maxTokens)
            }
        }
    }

    private var thermal: String {
        switch process.thermalState {
        case .nominal: "nominal"
        case .fair: "fair"
        case .serious: "serious"
        case .critical: "critical"
        @unknown default: "unknown"
        }
    }

    private var battery: String {
        switch device.batteryState {
        case .charging: "charging"
        case .full: "full"
        case .unplugged: "unplugged"
        default: "unknown"
        }
    }

    private func read(_ engine: Engine, _ sample: Sample, _ rep: Int, _ fields: Fields, maxTokens: Int) async throws {
        enteredBackground = UIApplication.shared.applicationState == .background
        let observer = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.enteredBackground = true }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        var record = fields
        record["sample"] = sample.name
        record["rep"] = rep
        record["thermalStart"] = thermal
        record["batteryStart"] = device.batteryLevel
        record["batteryState"] = battery
        record["lowPowerMode"] = process.isLowPowerModeEnabled
        let sampler = try begin("readStart", &record)
        let start = process.systemUptime
        var raw = ""
        var wall: Double?
        do {
            let format = try ResponseFormat.json(schema: sample.schema)
            let config = try ConversationConfig(
                systemMessage: Message(sample.system, role: .system),
                samplerConfig: SamplerConfig(topK: 1, topP: 1, temperature: 0, seed: 0),
                thinkingConfig: ThinkingConfig(enableThinking: false), enableResponseFormat: true)
            let conversation = try await engine.createConversation(with: config)
            defer { conversation.close() }
            let answer = try await conversation.sendMessage(Message(sample.user), responseFormat: format)
            wall = process.systemUptime - start
            raw = answer.toString
            record["finish"] = answer.finishReason
            if let finish = answer.finishReason,
               finish.range(of: #"^(length|max[-_ ]?tokens?|over context)$"#,
                            options: [.regularExpression, .caseInsensitive]) != nil {
                record["overContext"] = true
            }
            let stats = try conversation.getBenchmarkInfo()
            let limit = stats.maxNumTokens > 0 ? stats.maxNumTokens : maxTokens
            record["maxNumTokens"] = limit
            record["prefillTokens"] = stats.lastPrefillTokenCount
            record["decodeTokens"] = stats.lastDecodeTokenCount
            for (key, value) in [("ttft", stats.timeToFirstTokenInSecond),
                                 ("prefillTps", stats.lastPrefillTokensPerSecond),
                                 ("decodeTps", stats.lastDecodeTokensPerSecond)] {
                if value.isFinite && value >= 0 {
                    record[key] = value
                } else {
                    record["error"] = "Invalid measurement for " + key
                }
            }
            if stats.lastDecodeTokenCount + stats.lastPrefillTokenCount >= min(limit, maxTokens) {
                record["overContext"] = true
            }
        } catch {
            record["error"] = error.localizedDescription
        }
        record["wallSeconds"] = wall ?? (process.systemUptime - start)
        record["raw"] = raw
        record["leftForeground"] = enteredBackground || UIApplication.shared.applicationState == .background
        record["thermalEnd"] = thermal
        record["batteryEnd"] = device.batteryLevel
        record["batteryStateEnd"] = battery
        record.merge(sampler.finish()) { old, _ in old }
        try journal.append("readEnd", record)
        results[results.count - 1].add(record)
    }
}
