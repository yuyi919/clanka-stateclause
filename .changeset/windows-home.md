---
"clanka": patch
---

Fix CLI and ACP startup on Windows when `HOME` is missing or empty. Clanka
now uses `USERPROFILE` or the `HOMEDRIVE` and `HOMEPATH` pair for settings,
sessions, user MCP configuration, policies and skills.
