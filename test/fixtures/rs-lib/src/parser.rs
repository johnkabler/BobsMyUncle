use crate::shapes::Circle;
use crate::Error;

pub fn parse() -> Result<Circle, Error> {
    Ok(Circle)
}

#[cfg(test)]
mod tests;
