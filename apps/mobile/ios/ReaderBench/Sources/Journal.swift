#if !DEBUG
#error("Reader Bench requires Debug.")
#endif

import Foundation

typealias Fields = [String: Any]

struct Journal {
    let directory: URL
    var log: URL { directory.appendingPathComponent("bench.jsonl") }
    var snapshot: URL { directory.appendingPathComponent("memory.json") }

    func append(_ event: String, _ fields: Fields) throws {
        var record = fields
        record["event"] = event
        var data = try JSONSerialization.data(withJSONObject: record)
        data.append(10)
        if !FileManager.default.fileExists(atPath: log.path) {
            try Data().write(to: log, options: .withoutOverwriting)
        }
        let handle = try FileHandle(forWritingTo: log)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
        try handle.synchronize()
    }

    func recover() throws {
        guard FileManager.default.fileExists(atPath: log.path) else { return }
        let data = try Data(contentsOf: log)
        let complete = data.prefix(upTo: data.lastIndex(of: 10).map { $0 + 1 } ?? 0)
        if complete.count != data.count {
            let handle = try FileHandle(forWritingTo: log)
            defer { try? handle.close() }
            try handle.truncate(atOffset: UInt64(complete.count))
        }
        var pending = [String: Fields]()
        for line in complete.split(separator: 10) {
            guard let record = try JSONSerialization.jsonObject(with: line) as? Fields,
                  let id = record["readId"] as? String else { continue }
            switch record["event"] as? String {
            case "loadStart", "readStart": pending[id] = record
            case "load", "readEnd", "killed": pending[id] = nil
            default: break
            }
        }
        for (id, var record) in pending {
            if let bytes = try? Data(contentsOf: snapshot),
               let last = try? JSONSerialization.jsonObject(with: bytes) as? Fields,
               last["readId"] as? String == id {
                record.merge(last) { _, new in new }
            }
            try append("killed", record)
        }
    }
}
