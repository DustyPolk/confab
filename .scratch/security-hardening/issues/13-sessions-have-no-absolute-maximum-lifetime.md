# Sessions have no absolute maximum lifetime

Status: done

Source: pre-release security audit (low). Sessions slide on activity with no absolute cap, so a stolen but regularly used session cookie never expires. Product decision needed: absolute lifetime (for example 30 or 90 days), re-authentication behavior, and an operator setting.

Resolved by `.scratch/speed-and-security/issues/03-sessions-end-after-90-days.md`: a session ends 90 days after sign-in, with no operator setting.
