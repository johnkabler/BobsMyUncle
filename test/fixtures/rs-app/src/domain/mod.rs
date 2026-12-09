pub mod order;

pub use self::order::Order;

pub trait Repo {
    fn save(&self, order: &Order) -> Result<(), String>;
}
