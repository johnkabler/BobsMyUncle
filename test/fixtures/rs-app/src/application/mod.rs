use crate::domain::{Order, Repo};

pub struct Service<R: Repo> {
    pub repo: R,
}

impl<R: Repo> Service<R> {
    pub fn place(&self, order: &Order, express: bool) -> Result<(), String> {
        match (express, order.items.len()) {
            (_, 0) => Err("empty".into()),
            (true, n) if n > 5 => Err("manual review".into()),
            _ => self.repo.save(order),
        }
    }
}
