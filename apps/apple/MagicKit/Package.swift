// swift-tools-version: 6.2

import PackageDescription

let package = Package(
    name: "MagicKit",
    platforms: [.macOS(.v26), .iOS(.v26)],
    products: [.library(name: "MagicKit", targets: ["MagicKit"])],
    targets: [
        .target(name: "MagicKit"),
        .testTarget(name: "MagicKitTests", dependencies: ["MagicKit"]),
    ]
)
