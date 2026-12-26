// Compile the host's decision function directly, without duplicating its implementation.
#[path = "../../../crates/nestd-core/src/lease.rs"]
mod lease;

fn main() {
    let bounds = [0u64, 1, 2, 249, 250, 251, 999, 5000, 1 << 32, 1 << 63, u64::MAX];
    for mono in bounds {
        for boot in bounds {
            let ms = match lease::check(mono, boot) {
                lease::LeaseCheck::Expired => 0,
                lease::LeaseCheck::Valid { recheck_ms } => recheck_ms,
            };
            println!("{mono} {boot} {ms}");
        }
    }
}
