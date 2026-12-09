use probe_lib::shapes::Square;
use probe_lib::parse;

#[test]
fn parses() {
    assert!(parse().is_ok());
    let _ = Square(probe_lib::shapes::Circle);
}
