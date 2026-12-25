#if !DEBUG
#error("Reader Bench requires Debug.")
#endif

import SwiftUI

struct Summary: Identifiable {
    let id = UUID()
    let model: String
    let sample: String
    var issue: String?
    var reps = 0
    var slowest = 0.0
    var speed = 0.0
    var peak = 0.0
    var thermal = ""
    var battery = ""
    var rows = [String]()

    mutating func add(_ record: Fields) {
        reps += 1
        slowest = max(slowest, record["wallSeconds"] as? Double ?? 0)
        speed = record["decodeTps"] as? Double ?? 0
        peak = max(peak, Double(record["peakBytes"] as? UInt64 ?? 0) / 1e9)
        thermal = record["thermalEnd"] as? String ?? ""
        let level = record["batteryEnd"] as? Float ?? -1
        battery = level < 0 ? "—" : String(format: "%.0f%%", level * 100)
        if let error = record["error"] as? String {
            issue = error
        } else if record["overContext"] as? Bool == true {
            issue = "over context"
        } else if let raw = record["raw"] as? String,
                  let report = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? Fields,
                  let panels = report["panels"] as? [Fields] {
            rows.append(String(panels.reduce(0) { $0 + (($1["rows"] as? [Any])?.count ?? 0) }))
        } else {
            issue = "Invalid JSON"
        }
    }
}

@main
struct ReaderBenchApp: App {
    @StateObject private var runner = Runner()

    var body: some Scene {
        WindowGroup {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("Reader Bench").font(.largeTitle.bold())
                    Spacer()
                    Button("Start") { Task { await runner.start() } }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.large)
                        .disabled(runner.running)
                }
                Text(runner.step).font(.title3.monospacedDigit())
                ScrollView {
                    ForEach(runner.results) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(item.model).bold()
                            Text(item.sample)
                            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
                                GridRow {
                                    Text("Reps")
                                    Text("Slowest s")
                                    Text("Dec t/s")
                                    Text("Peak GB")
                                }.foregroundStyle(.secondary)
                                GridRow {
                                    Text("\(item.reps)")
                                    Text(String(format: "%.1f", item.slowest))
                                    Text(String(format: "%.1f", item.speed))
                                    Text(String(format: "%.2f", item.peak))
                                }
                            }
                            Text("Thermal \(item.thermal)   Battery \(item.battery)")
                            if let issue = item.issue {
                                Text(issue).foregroundStyle(.red)
                            } else {
                                Text("Rows " + item.rows.joined(separator: " / "))
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 8)
                        Divider()
                    }
                }.font(.headline.monospacedDigit())
            }
            .padding()
            .task { await runner.launch() }
        }
    }
}
