
// Appended verbatim to nestd-core's lifecycle.rs by check.sh. No transition logic here.
fn vm_code(vm: Vm) -> u8 {
    match vm {
        Vm::Absent => 0,
        Vm::Running => 1,
        Vm::Paused(holder) => 2 + holder as u8,
    }
}

fn main() {
    use Holder::*;
    let vms = [Vm::Absent, Vm::Running, Vm::Paused(Suspend), Vm::Paused(Archive),
               Vm::Paused(Checkpoint), Vm::Paused(Fence)];
    let actions = [
        Input::Start, Input::Pause(Suspend), Input::Pause(Archive), Input::Pause(Checkpoint), Input::Pause(Fence),
        Input::Unpause(Suspend), Input::Unpause(Archive), Input::Unpause(Checkpoint), Input::Unpause(Fence),
        Input::Stop, Input::Ran, Input::BootFailed, Input::Suspend, Input::SuspendLanded, Input::SuspendRolledBack,
        Input::Resume, Input::Archive, Input::ArchiveLanded, Input::ArchiveRolledBack, Input::Fence, Input::Destroy,
    ];
    for state in STATES {
        let exit = match vm_exited(state) {
            VmExit::Wait => 0, VmExit::Fence => 1, VmExit::Ignore => 2,
        };
        println!("exit {} {}", state as u8, exit);
        for vm in vms {
            for (i, input) in actions.iter().enumerate() {
                let mut observed = Incarnation::at(State::Creating, vm);
                observed.follow(state, *input);
                assert_eq!((observed.state, observed.before_archive), (state, state));
                println!("follow {} {} {} {}", state as u8, vm_code(vm), i, vm_code(observed.vm));
            }
            for before_archive in STATES {
                for (i, input) in actions.iter().enumerate() {
                    let mut row = Incarnation { state, vm, before_archive };
                    let refusal = match row.step(*input) {
                        Ok(()) => 0,
                        Err(Refusal::NotFrom(s)) => { assert_eq!(s, state); 1 }
                        Err(Refusal::VmIs(v)) => { assert_eq!(v, vm); 2 }
                        Err(Refusal::HeldBy(by)) => { assert_eq!(Vm::Paused(by), vm); 3 }
                    };
                    println!("step {} {} {} {} {} {} {} {}", state as u8, vm_code(vm), before_archive as u8, i,
                             row.state as u8, vm_code(row.vm), row.before_archive as u8, refusal);
                }
            }
        }
        for tombstone in [false, true] {
            for present in [false, true] {
                for local in [0, 1, 2, u64::MAX] {
                    for epoch in [0, 1, 2, u64::MAX] {
                        let admission = match admit_create(tombstone, present.then_some((local, state)), epoch) {
                            Admission::Create => 0,
                            Admission::AlreadyRunning => 1,
                            Admission::FencedHere => 2,
                            Admission::NewerHere(at) => { assert_eq!(at, local); 3 }
                            Admission::Supersede(at) => { assert_eq!(at, local); 4 }
                        };
                        println!("admit {} {} {} {} {} {}", state as u8, tombstone, present, local, epoch, admission);
                    }
                }
            }
        }
    }
}
