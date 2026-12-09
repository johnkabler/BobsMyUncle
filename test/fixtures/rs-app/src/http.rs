use crate::application::Service;
use crate::domain::Repo;

pub const ROUTE: &str = "/orders";

pub fn handle<R: Repo>(_s: &Service<R>) {}
