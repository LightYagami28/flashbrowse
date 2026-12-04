//! Action executors (`click`, `fill`, `scroll`, `keys`).
//!
//! `select` lives in `session::select` because it spans both engines and needs
//! the session's action map, frame offsets, and real input.

pub mod click;
pub mod fill;
pub mod keys;
pub mod scroll;

pub use click::box_center;
pub use scroll::ScrollDirection;
