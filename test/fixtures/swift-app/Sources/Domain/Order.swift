import Foundation
import HTTP

public protocol Repo {
    func save(_ order: Order) throws
}

public struct Item {
    public let price: Int
    public let qty: Int
}

public struct Order {
    public var items: [Item]

    public func total(member: Bool) -> Int {
        var sum = 0
        for it in items {
            if it.qty > 10 && member {
                sum += it.price * it.qty * 9 / 10
            } else {
                sum += it.price * it.qty
            }
        }
        return sum
    }
}

extension Order {
    fileprivate func label() -> String { Route.path }
}
