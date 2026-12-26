// Generate Rattle calls with expected results from Nest's actual Rust implementation.
extern crate alloc;
#[allow(dead_code)]
#[path = "../../../crates/nestd-core/src/incarnation.rs"]
mod rust;
use rust::{Disposition, MetaRead, MetaVersion};
use std::time::Duration;

fn main() {
    let epochs = [
        0,
        1,
        2,
        255,
        u32::MAX as u64,
        1 << 32,
        1 << 63,
        u64::MAX - 1,
        u64::MAX,
    ];
    for f in epochs {
        for e in epochs {
            for p in [false, true] {
                let old = p.then_some(f);
                println!(
                    "fenced_after({p}, {f}, {e}) != {}",
                    rust::fenced_after(old, e)
                );
                println!("refuses({p}, {f}, {e}) != {}", rust::refuses(old, e));
                let version = match rust::meta_version(old, e) {
                    MetaVersion::Current => 0,
                    MetaVersion::Other(v) => {
                        assert_eq!(v, f);
                        1
                    }
                    MetaVersion::Missing => 2,
                };
                println!("meta_version({p}, {f}, {e}) != {version}");
            }
            println!("destroy_prunes({f}, {e}) != {}", rust::destroy_prunes(f, e));
            println!("run_prunes({f}, {e}) != {}", rust::run_prunes(f, e));
        }
    }
    for (tag, read) in [
        MetaRead::ThisIncarnation,
        MetaRead::AnotherIncarnation,
        MetaRead::Unusable,
        MetaRead::Unreadable,
    ]
    .into_iter()
    .enumerate()
    {
        let action = match rust::disposition(read) {
            Disposition::Found => 0,
            Disposition::Remove => 1,
            Disposition::Keep => 2,
        };
        println!("disposition({tag}) != {action}");
    }
    for a in [false, true] {
        for b in [false, true] {
            println!(
                "deletes_unreported({a}, {b}) != {}",
                rust::deletes_unreported(a, b)
            );
            println!(
                "salvage_retryable({a}, {b}) != {}",
                rust::salvage_retryable(a, b)
            );
            for c in [false, true] {
                println!(
                    "reask_failure_ends_commit({a}, {b}, {c}) != {}",
                    rust::reask_failure_ends_commit(a, b, c)
                );
                let head = b.then_some(c);
                println!(
                    "nothing_to_salvage({a}, {b}, {c}) != {}",
                    rust::nothing_to_salvage(a, head.as_ref(), &true)
                );
            }
        }
    }
    for n in [
        0,
        1,
        1_000_000_000,
        149_999_999_999,
        150_000_000_000,
        150_000_000_001,
        299_999_999_999,
        300_000_000_000,
        u64::MAX,
    ] {
        println!(
            "retire_backoff_ns({n}) != {}",
            rust::retire_backoff(Duration::from_nanos(n)).as_nanos()
        );
    }
}
