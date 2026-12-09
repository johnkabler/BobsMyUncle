use crate::http::ROUTE;

pub struct Order {
    pub items: Vec<Item>,
}

pub struct Item {
    pub price: u32,
    pub qty: u32,
}

impl Order {
    pub fn total(&self, member: bool) -> u32 {
        let mut sum = 0;
        for it in &self.items {
            if it.qty > 10 && member {
                sum += it.price * it.qty * 9 / 10;
            } else {
                sum += it.price * it.qty;
            }
        }
        sum
    }

    fn label(&self) -> &'static str {
        ROUTE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totals() {
        if (Order { items: vec![] }).total(false) != 0 {
            panic!("total");
        }
    }
}
