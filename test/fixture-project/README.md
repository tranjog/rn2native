# Fixture project

A tiny, synthetic native project in the layout rn2native works on, for rn2native's own tests. Its
`.rn2native/` directory marks it as the project root, so the tests run with this as the current
directory (`npm test`). Nothing here is a real app: names, flows and data are made up.

Its identity is in `.rn2native/config.json`: the app `com.example.myapp`, the Xcode project
`ios/MyApp.xcodeproj`, and the Android namespace `com.example.myapp`.
