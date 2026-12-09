use super::*;

fn helper(n: i32) -> i32 {
    if n > 1 { n } else { 0 }
}

#[test]
fn parses() {
    assert!(parse().is_ok());
    assert_eq!(helper(2), 2);
}
