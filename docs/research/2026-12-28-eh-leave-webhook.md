# EH Payroll leave webhook: what it sends

Tested live on 28 December 2026, on the test EH business, with a throwaway Worker that logged only field names, event names and how each delivery was signed. No pay run was created.

## Findings

**Registering**
- `POST /business/{id}/webhookregistrations` with `webHookUri`, `secret`, `description`, `isPaused`, `filters` and `headers` gave HTTP 201. No request to the address was seen before the first event.
- An unknown filter gives HTTP 400, registers nothing, and names every filter it didn't recognise. So sending candidates plus one made-up name shows which are real.
- `GET .../webhookregistrations` returns the **secret in full**, to anyone with the API key. Don't log that response.

- EH looks the address's domain up first. One that doesn't exist gives HTTP 400, so use a real one, even for a test.
- `PUT .../webhookregistrations/{id}` with the full body replaces the registration, secret included. `DELETE .../{id}` removes one. `DELETE` without an ID is documented as removing them all, so never use it.
- Secrets of 8 to 65 characters were all accepted.

**Event names EH accepts** (from 739 candidates, so there may be others)
- Leave: `LeaveRequestCreated`, `LeaveRequestUpdated`, `LeaveRequestApproved`, `LeaveRequestDeclined`, `LeaveRequestCancelled`
- Pay runs: `PayRunFinalised`, `PayRunDeleted`
- Employees: `EmployeeCreated`, `EmployeeUpdated`, `EmployeeTerminated`
- Timesheets: `TimesheetCreated`, `TimesheetUpdated`, `TimesheetDeleted`, `TimesheetApproved`, `TimesheetRejected`
- `*`
- No leave balance event was found.

**Which event each change sends.** All seven arrived within about two seconds, one event each.

| Change | Event |
|---|---|
| Leave created, pending | `LeaveRequestCreated` |
| Pending leave approved | `LeaveRequestApproved` |
| **Leave created with `automaticallyApprove: true`** | **`LeaveRequestCreated` only. No `LeaveRequestApproved`** |
| Approved leave edited (7.6 h to 3.8 h) | `LeaveRequestUpdated` |
| Approved leave declined | `LeaveRequestDeclined` |
| Leave deleted (it becomes `Cancelled`) | `LeaveRequestCancelled` |

So the sync must listen for all five leave events. Listening for approvals alone misses auto-approved leave.

**Signing**
- Header `ms-signature`, value `sha256=` then the HMAC SHA-256 of the raw body in hex. The key is the secret as plain text.
- Compare without regard to letter case: the probe did, so the case EH uses wasn't recorded.
- Headers set at registration arrive on every delivery.
- There is no timestamp header, so a copied delivery can be replayed. That's harmless here: it only refreshes a balance from EH again.

**Body**

    { Id, Attempt, Properties: {},
      Notifications: [ { Action, TotalHours, HoursApplied, Id, EmployeeId,
        LeaveCategoryId, Employee, LeaveCategory, FromDate, ToDate, Notes,
        Status, AttachmentId, BusinessId } ] }

`Employee` is the person's name, and `Notes` is free text. Never log the body. The sync needs only `Action`, `EmployeeId` and `BusinessId`.

## Not tested

- Whether EH retries a failed delivery. `Attempt` suggests it does.
- Several notifications in one delivery.
- `PayRunFinalised`: the name is accepted, but no delivery has been seen. Finalising in this business could lodge with the ATO.
- Changes made in EH's own screens instead of the API.

## A trap when creating test employees

`POST /employee/unstructured` without `matchType=None` merged into an existing test employee with the same Tax File Number, and overwrote the fields sent (ADR-0010). The response doesn't say so. Always send `matchType=None`, and check that the ID returned wasn't in the employee list beforehand. The sync's own creates already send it.
