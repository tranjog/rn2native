import Foundation
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

/// Renders a feature's screen for named states, on the host with no simulator (`rn2native feature render`).
///
/// States come from `RN2NATIVE_RENDER_STATES` (a JSON object, name → state) when set, else from `defaults`.
/// A given state only needs the fields it changes: they're laid over `defaults["initial"]`, as Kotlin
/// fills missing fields from the constructor's defaults.
/// Each image is written to `$RN2NATIVE_RENDER_DIR/<name>.png` when that is set. Images are for iteration,
/// never a parity verdict: macOS draws system controls differently from iOS.
@MainActor
public enum Render {
    /// An iPhone screen in points (393 x 852), at 3x.
    public static let size = CGSize(width: 393, height: 852)
    public static let scale: CGFloat = 3

    @discardableResult
    public static func states<State: Codable, Content: View>(
        _ defaults: [String: State],
        environment: [String: String] = ProcessInfo.processInfo.environment,
        @ViewBuilder content: (State) -> Content
    ) throws -> [String: CGImage] {
        var states = defaults
        if let json = environment["RN2NATIVE_RENDER_STATES"] {
            states = try overrides(json, over: defaults["initial"] ?? defaults.values.first)
        }
        let directory = environment["RN2NATIVE_RENDER_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let directory {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        var images: [String: CGImage] = [:]
        for (name, state) in states {
            let renderer = ImageRenderer(content: content(state).frame(width: size.width, height: size.height))
            renderer.scale = scale
            guard let image = renderer.cgImage else { throw RenderError.empty(name) }
            images[name] = image
            if let directory {
                try write(image, to: directory.appendingPathComponent("\(name).png"))
            }
        }
        return images
    }

    /// Decodes each named state after laying its top-level fields over `base`.
    nonisolated static func overrides<State: Codable>(_ json: String, over base: State?) throws -> [String: State] {
        guard let given = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: [String: Any]] else {
            throw RenderError.invalidStates
        }
        var baseFields: [String: Any] = [:]
        if let base {
            baseFields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(base)) as? [String: Any] ?? [:]
        }
        return try given.mapValues { fields in
            let merged = baseFields.merging(fields) { _, new in new }
            return try JSONDecoder().decode(State.self, from: JSONSerialization.data(withJSONObject: merged))
        }
    }

    private static func write(_ image: CGImage, to url: URL) throws {
        guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)
        else { throw RenderError.unwritable(url.path) }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { throw RenderError.unwritable(url.path) }
    }
}

public enum RenderError: Error, Equatable {
    case empty(String)
    case unwritable(String)
    case invalidStates
}
