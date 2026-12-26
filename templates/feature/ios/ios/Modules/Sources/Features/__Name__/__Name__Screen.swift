import Core
import DesignSystem
import SwiftUI

/// Draws a state and reports actions; holds no model (IOS-ARCH-005). Snapshots render this directly.
public struct __Name__Screen: View {
    let state: __Name__Model.State
    let send: (__Name__Model.Action) -> Void

    public init(
        state: __Name__Model.State,
        send: @escaping (__Name__Model.Action) -> Void
    ) {
        self.state = state
        self.send = send
    }

    public var body: some View {
        __Prefix__Color.background
            .ignoresSafeArea()
    }
}

/// Binds the model to the screen.
public struct __Name__View: View {
    @State private var model: __Name__Model

    public init(model: __Name__Model) {
        _model = State(initialValue: model)
    }

    /// How the app shell shows the feature (its FeatureRegistry).
    public init(environment: AppEnvironment) {
        self.init(model: __Name__Model(dependencies: .init(environment: environment)))
    }

    public var body: some View {
        __Name__Screen(state: model.state) { model.send($0) }
            .onAppear { model.send(.onAppear) }
    }
}
