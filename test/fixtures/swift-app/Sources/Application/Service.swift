import Domain

public final class Service {
    private let repo: Repo

    public init(repo: Repo) { self.repo = repo }

    public func place(_ order: Order, express: Bool) throws {
        guard !order.items.isEmpty else { throw ServiceError.empty }
        switch (express, order.items.count) {
        case (true, let n) where n > 5:
            throw ServiceError.review
        default:
            try repo.save(order)
        }
    }
}

enum ServiceError: Error { case empty, review }
