# 03: Some underscores and backslashes of Slack text disappear

**What to build:** Imported text shows every underscore and backslash that Slack shows.

**Status:** ready-for-agent

**Evidence:** Both happen on 0.8.1-beta.1, in `src/web/slack-export/text.ts`:

- `__init__.py and __main__` shows as "init.py and main". Slack's underscores mean italics only as a pair of single ones, but Markdown reads two as bold.
- `C:\*.txt C:\*.md` shows as `C:\.txt C:\.md`. The backslash that is there already escapes the one that is added before the asterisk.

**How to test:** Make random texts of asterisks, underscores, backslashes, brackets, and words. Import them, and compare the text on the page with what Slack shows.

- [ ] Both examples show as in Slack, and real italics and bold stay.
- [ ] The test with random texts passes, and fails on the code of 0.8.1-beta.1.
