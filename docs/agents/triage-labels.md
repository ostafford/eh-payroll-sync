# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

`waiting-on-client` is this repo's own label, outside the five roles: the ticket needs answers from a client before design or build. `needs-info` is for missing details from whoever reported the issue.

`eh-relay` is another. `integrator-relay/` puts it on the alerts it files from clients' running copies. An agent leaves both kinds alone, and doesn't treat a missing triage label on them as a request to triage.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.
