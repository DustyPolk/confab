# Search results display raw markdown instead of rendered text

Status: needs-triage

Source: pre-release security audit (low). Message search results show the stored markdown source (asterisks, backticks, mention tokens) rather than rendered or plain text. Product decision needed: render with the existing formatter, or strip to plain text snippets. Check any rendering path keeps the current sanitizing guarantees.
