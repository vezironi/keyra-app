//! Account / sync protocol (client half). See keyra-server/protocol/PROTOCOL.md.

pub mod cache;
pub mod commands;
pub mod crypto;
pub mod files;
pub mod leftovers;
pub mod records;
pub(crate) mod http;
