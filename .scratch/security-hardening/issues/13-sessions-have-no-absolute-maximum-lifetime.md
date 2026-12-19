# Sessions have no absolute maximum lifetime

Status: needs-triage

Source: pre-release security audit (low). Sessions slide on activity with no absolute cap, so a stolen but regularly used session cookie never expires. Product decision needed: absolute lifetime (for example 30 or 90 days), re-authentication behavior, and an operator setting.
