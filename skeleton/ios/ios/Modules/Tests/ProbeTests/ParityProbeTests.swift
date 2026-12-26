import Core
import Foundation
import Testing

@testable import Probe

@MainActor
struct ParityProbeTests {
    private func directory(_ files: [String: String] = [:]) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        for (name, text) in files {
            try text.write(to: url.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        return url
    }

    private func read(_ url: URL, _ name: String) throws -> [String: Any] {
        let data = try Data(contentsOf: url.appendingPathComponent(name))
        return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @Test func theSeededClockStartsAtTheSeededTimeAndRunsOn() throws {
        let start = Date(timeIntervalSince1970: 0)
        let probe = try ParityProbe(
            report: ParityReport(), directory: try directory(["config.clock": "2026-11-07T08:00:00Z"]), now: { start })
        #expect(probe.clock.now() == ISO8601DateFormatter().date(from: "2026-11-07T08:00:00Z"))
        #expect(probe.seeded)
    }

    @Test func stateHoldsTheRouteAndReportedValues() throws {
        let url = try directory()
        let report = ParityReport()
        let probe = try ParityProbe(report: report, directory: url)
        probe.navigated(to: "Login")
        report.report("auth", ["signedIn": false])
        report.store("settings", ["theme": "dark"])
        let state = try read(url, "state.json")
        #expect(state["schema"] as? String == "rn2native-parity-state/1")
        #expect(state["route"] as? String == "Login")
        #expect((state["auth"] as? [String: Bool])?["signedIn"] == false)
        #expect((try read(url, "persisted.json")["settings"] as? [String: String])?["theme"] == "dark")
    }

    @Test func requestsAreTracedWithTheRouteAndSecretsRedacted() throws {
        let url = try directory(["config.mocks": #"{"hold": ["Feed"], "fail": ["Login"]}"#])
        let probe = try ParityProbe(report: ParityReport(), directory: url)
        #expect(probe.mock(for: "Feed") == .hold)
        #expect(probe.mock(for: "Login") == .fail)
        #expect(probe.mock(for: "Other") == nil)
        probe.navigated(to: "Login")
        probe.record(["kind": "http", "method": "POST", "body": ["email": "a@b.c", "password": "x"], "status": 200])
        let line = try String(contentsOf: url.appendingPathComponent("network-trace.jsonl"), encoding: .utf8)
        #expect(line.contains(#""route":"Login""#))
        #expect(line.contains(#""password":"<redacted>""#))
    }

    @Test func malformedMocksStopTheApp() throws {
        #expect(throws: ProbeError.self) {
            try ParityProbe(report: ParityReport(), directory: try directory(["config.mocks": #"{"hold": "Feed"}"#]))
        }
    }
}
