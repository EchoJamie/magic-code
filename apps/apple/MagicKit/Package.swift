// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "MagicKit",
    platforms: [.macOS(.v26), .iOS(.v26)],
    products: [.library(name: "MagicKit", targets: ["MagicKit"])],
    dependencies: [
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.106.1"),
        .package(url: "https://github.com/apple/swift-nio-ssl.git", from: "2.39.1")
    ],
    targets: [
        .target(name: "MagicKit", dependencies: [
            .product(name: "NIOCore", package: "swift-nio"),
            .product(name: "NIOHTTP1", package: "swift-nio"),
            .product(name: "NIOPosix", package: "swift-nio"),
            .product(name: "NIOWebSocket", package: "swift-nio"),
            .product(name: "NIOSSL", package: "swift-nio-ssl")
        ]),
        .testTarget(name: "MagicKitTests", dependencies: ["MagicKit"]),
    ]
)
