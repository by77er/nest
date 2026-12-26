------------------------------ MODULE Pressure ------------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLE s

Init == s = [phase |-> "run", writes |-> 0, disk |-> 0, cut |-> 0,
             head |-> 0, attempt |-> 0, accepted |-> 0, ack |-> 0,
             wake |-> FALSE, lost |-> FALSE, reset |-> FALSE, valid |-> TRUE]

Write == /\ s.phase \in {"run", "drain"}
         /\ s.writes < 2
         /\ s' = [s EXCEPT !.writes = @ + 1]
Start == /\ s.phase = "run" /\ s.attempt < 2
         /\ s' = [s EXCEPT !.phase = "drain", !.attempt = @ + 1, !.ack = 0]
Freeze == /\ s.phase = "drain"
          /\ s' = [s EXCEPT !.phase = "frozen"]
Flush == /\ s.phase = "frozen"
         /\ s' = [s EXCEPT !.phase = "flushed", !.disk = s.writes]
BadFlush == /\ s.phase = "frozen" /\ Fault = "ignoreFlush"
            /\ s' = [s EXCEPT !.phase = "flushed"]
LateWrite == /\ s.phase = "flushed" /\ Fault = "unfrozen" /\ s.writes < 2
             /\ s' = [s EXCEPT !.writes = @ + 1]
Missing == /\ s.phase = "flushed" /\ Fault = "missing"
           /\ s' = [s EXCEPT !.phase = "acked"]
Publish == /\ s.phase = "flushed"
           /\ s' = [s EXCEPT !.phase = "published", !.cut = s.disk]
Commit == /\ s.phase = "published" /\ s.valid
          /\ s' = [s EXCEPT !.phase = "waiting", !.head = s.cut,
                            !.accepted = s.attempt]
Receive == /\ s.phase = "waiting"
           /\ s' = [s EXCEPT !.phase = "acked", !.ack = s.accepted]
Replay == /\ s.phase = "published" /\ s.lost /\ s.accepted > 0
          /\ s.accepted < s.attempt /\ Fault = "oldReply"
          /\ s' = [s EXCEPT !.phase = "acked", !.ack = s.accepted]
Rollback == /\ s.phase \in {"drain", "frozen", "flushed", "published", "waiting"}
            /\ s.valid
            /\ s' = [s EXCEPT !.phase = "run", !.lost = s.lost \/ s.phase = "waiting"]
Reset == /\ s.phase \in {"waiting", "acked"} /\ ~s.reset
         /\ s' = [s EXCEPT !.phase = "waiting", !.ack = 0, !.reset = TRUE]
Wake == /\ s.phase \notin {"restored", "crash"} /\ ~s.wake
        /\ s' = [s EXCEPT !.wake = TRUE]
Fence == /\ s.valid /\ s.phase \notin {"off", "restored", "crash"}
         /\ s' = [s EXCEPT !.valid = FALSE]
Stop == /\ (s.phase = "acked" \/ (Fault = "early" /\ s.phase = "published"))
        /\ (s.valid \/ Fault = "staleLease")
        /\ s' = [s EXCEPT !.phase = "off"]
Restore == /\ s.phase = "off" /\ s.wake
           /\ s' = [s EXCEPT !.phase = "restored", !.disk = s.head]
Crash == /\ s.phase \notin {"off", "restored", "crash"}
         /\ s' = [s EXCEPT !.phase = "crash", !.disk = s.head]
Next == Write \/ Start \/ Freeze \/ Flush \/ BadFlush \/ LateWrite \/ Missing \/ Publish
        \/ Commit \/ Receive \/ Replay \/ Rollback \/ Reset \/ Wake \/ Fence
        \/ Stop \/ Restore \/ Crash
Spec == Init /\ [][Next]_s
Planned == s.phase \in {"off", "restored"}
Durable == Planned => s.head = s.writes
Authorized == Planned => (s.valid /\ s.ack = s.attempt /\ s.accepted = s.attempt)
Recovered == s.phase = "restored" => s.disk = s.writes
CrashLossless == s.phase = "crash" => s.disk = s.writes
NoRetryRestore == ~(s.phase = "restored" /\ s.lost /\ s.writes = 2 /\ s.reset)
=============================================================================
