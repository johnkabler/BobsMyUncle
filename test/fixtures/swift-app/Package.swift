// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Shop",
    targets: [
        .target(name: "Domain", dependencies: []),
        .target(name: "Application", dependencies: ["Domain"]),
        .target(name: "HTTP", dependencies: ["Application"], path: "Web"),
        .testTarget(name: "DomainTests", dependencies: ["Domain"]),
    ]
)
