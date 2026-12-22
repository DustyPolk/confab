# No endpoint to revoke a single pending password reset link

Status: done

Source: pre-release security audit (low). Admins can issue password reset links but cannot revoke one that is still pending without resetting the member another way. Add a revoke endpoint and UI action, mirroring Invite revoke, with an audit entry. Product decision on who may revoke (Admin only, or the member too).

Done in `.scratch/speed-and-security/issues/02-admin-resets-go-to-the-member.md`: an Admin can cancel any
pending link, and the Member can cancel one an Admin made. `password_resets.revoked_by` records who did.
