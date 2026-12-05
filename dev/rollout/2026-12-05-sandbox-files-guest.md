# Sandbox files: the guest side (2026-12-05)

[File transfer](../../docs/interfaces/host-guest/README.md#file-transfer): the guest serves `FileGet`/`FilePut` and advertises `file_transfer`. The rest of the feature (runner, AgentDO) has its own rule.

- **Not a one-way deploy, and no ordering constraint.** Nothing stored; no Worker or host change. A runner sends these ops only to a guest whose `capabilities` include `file_transfer`, so any mix of runner and guest works.
- **The guest image is rebuilt by hand** (`images/guest/build-on-ec2.sh`, [deploy](../deploy.md)); until then every sandbox runs a guest without the capability and gets no file ops. Sandboxes booted on the new image advertise it; a memory snapshot taken with the old guest resumes without it.
- **Rolling the image back:** sandboxes on the old image don't advertise it, so runners don't send the ops; a runner acting on a capability it read before the guest changed gets `bad_request`, as from any guest without it.
- **No shim to drop.** `file_transfer` stays a capability while any guest in reach of a rollback lacks it.
