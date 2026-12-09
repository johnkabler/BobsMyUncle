use shop_core::domain::Order;

#[test]
fn empty() {
    assert_eq!(Order { items: vec![] }.total(true), 0);
}
