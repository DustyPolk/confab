# No endpoint to revoke a single pending password reset link

Status: needs-triage

Source: pre-release security audit (low). Admins can issue password reset links but cannot revoke one that is still pending without resetting the member another way. Add a revoke endpoint and UI action, mirroring Invite revoke, with an audit entry. Product decision on who may revoke (Admin only, or the member too).
