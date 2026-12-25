#if !DEBUG
#error("Reader Bench requires Debug.")
#endif

import Foundation
import os

final class MemorySampler {
    private let queue = DispatchQueue(label: "bench.memory")
    private let timer: DispatchSourceTimer
    private let snapshot: URL
    private let id: String
    private var peak: UInt64 = 0
    private var minimum = UInt64.max
    private var failure: String?

    init(_ journal: Journal, id: String) {
        self.id = id
        snapshot = journal.snapshot
        timer = DispatchSource.makeTimerSource(queue: queue)
        sample()
        timer.setEventHandler { [weak self] in self?.sample() }
        timer.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        timer.resume()
    }

    private var values: Fields {
        ["peakBytes": peak, "minAvailableBytes": minimum, "readId": id]
    }

    private static func footprint() -> UInt64 {
        var info = task_vm_info_data_t()
        let capacity = MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<integer_t>.stride
        var count = mach_msg_type_number_t(capacity)
        let status = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return status == KERN_SUCCESS ? info.phys_footprint : 0
    }

    private func sample() {
        let current = Self.footprint()
        if current == 0 { failure = "Cannot measure memory." }
        peak = max(peak, current)
        minimum = min(minimum, UInt64(os_proc_available_memory()))
        do {
            try JSONSerialization.data(withJSONObject: values).write(to: snapshot, options: .atomic)
        } catch {
            failure = error.localizedDescription
        }
    }

    func finish() -> Fields {
        timer.cancel()
        return queue.sync {
            sample()
            var result = values
            if let failure { result["error"] = failure }
            return result
        }
    }
}
