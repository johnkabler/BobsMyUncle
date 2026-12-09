import XCTest
@testable import Domain

final class OrderTests: XCTestCase {
    func testTotal() {
        XCTAssertEqual(Order(items: []).total(member: false), 0)
    }
}
