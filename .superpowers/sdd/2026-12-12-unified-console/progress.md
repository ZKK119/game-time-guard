# SDD ledger — plan: docs/superpowers/plans/2026-12-12-unified-console.md

BASE: f69b2da9c0f2f0b9555c76ce6529c1b5bc18c813
WORKTREE: C:/Users/Kiran/orca/workspaces/学习守护/unified-console

## Baseline

- `python -m pytest -q`: 1 passed; one pre-existing AnyIO/Pytest deprecation warning.
- Nine Node suites: 143/143 passed.

## Tasks

Task 1: complete (commit 079bb07, review clean)
Task 1: minor (deferred): C# DTO SelfTest does not assert each field's exact serialized type/value; JS schemaVersion own-property check is slightly permissive for non-JSON inherited objects. No contract blocker; final review should reconsider.
Task 2: complete (commit 85e8888, review clean)
Task 3: complete (commits 0151e0a, f287729, 270ae27; transactional accounting, History/DST/BridgeAdd response findings fixed and re-reviewed)
Task 4: complete (commits e40f83d, 662067a, f58d742; V2 bridge, production callback contract tests, interval overlap/cutover and body bounds; reviewer checked changes with no Critical/Important)
Task 5: complete (commits 9e6f5b6, 7993fdd, 8f241dd, 7293023, c0b66c9; running timer, PID attribution, interval attribution, diagnostic throttle/Unknown exit; reviewer final PASS)
Task 6: complete (initial status/state fields co-committed during Task5 Guard.cs work in 8f241dd; behavior fixes c4d10e5, 9f94c8a, 4f306cc; two parent-child immediate/grace and repeated-minimize findings fixed; final Task6 review PASS)
Task 7: complete (commits fa80072, 316d16b; console shell + real minimum-outer bounds, hidden/minimized restore, settings owner; independent review PASS)
Task 8: complete (commit pending; overview real state cards, day/week usage, bridge last-success in-memory marker, no fake pending-sync count)
Task 9: complete
Task 10: complete
Task 11: complete
Task 12: complete
Task 13: complete
Task 14: complete (commit 577ecbe; desktop TimerMode migration to "running", old paused not treated as emergency lock, extension migrate.js preserves rules/usage/records, strips auth fields, idempotent; README + 使用说明 updated; fixed two of my own flaky assertions - bridge success counting via monotonic SuccessCount, popup local-date-key)
Task 15: complete (commit pending; e2e-acceptance.test.js 10/10 with real compiled exe + real bridge; Node 233/233 across 16 files; pytest 1 passed now covering all suites; candidate game-time-1.9.0.zip sha256 b8270455... and SoftwareGuard.exe sha256 38f0501e...; NOT pushed, NO release, NOT merged to master)

## Last verification (Task 6)

- Isolated C# compile exit 0; SelfTest 94 passed, 0 failed.
- `node tests/bridge-contract.test.js`: PASS.
- `node tests/background.test.js`: 27/27.
- `git diff --check`: pass; worktree clean.
- Independent Task 6 re-review of lockout subset/grace/minimize behavior: PASS, no unresolved Important findings.

## Mobile console follow-up (2026-12-19)

- Mobile HTTPS lifecycle reviewed: desktop process activity or web activity starts the service; empty activity stops it after 30 seconds and revokes sessions.
- `desktop/安装.cmd` verified: copies `SoftwareGuard.exe`, `guard.ico`, `mobile.html/css/js`, and text instructions; uses the repository-root `%ROOT%\\extension` source; does not copy `guard.auth`, `config.json`, `usage.json`, or `usage.log`.
- Mobile service/API/HTTPS/page/bridge/background suites passed; e2e acceptance passed 10/10; full JavaScript suite passed; current `Guard.cs` build selftest passed 132/132; `git diff --check` passed.
- Mobile console transport was explicitly changed to plaintext HTTP per user authorization: `http://<private-LAN-IP>:17867/mobile`. Removed TLS/CA/ certificate generation and trust flow; retained private-LAN binding, Host/Origin checks, bounded HTTP parsing, authentication, short-lived sessions, CSRF, confirmation tickets and 30-second idle shutdown.
- HTTP-specific verification: `tests/mobile-https.test.js` now exercises plaintext HTTP; mobile API 17/17, service lifecycle 38/38, page 21/21, e2e acceptance 10/10, all JavaScript suites and `git diff --check` passed. The e2e compile harness also reported desktop `--selftest` all green.
- Desktop overview UI now includes a visible "手机连接" action, current mobile HTTP address/status, a "查看监控日志" action, and the latest six monitoring log lines. The log remains `usage.log` beside the executable and can be opened from the UI.
- UI font selection now detects installed fonts and falls back from Microsoft YaHei UI to Microsoft YaHei, SimHei, Segoe UI, Arial, then the system message-box font. Overview header layout was adjusted so the new buttons do not overlap at the tested DPI.
- Verification after this UI change: e2e acceptance 10/10 including desktop compile and selftest, dashboard 20/20, mobile page 21/21, all JavaScript suites, and `git diff --check` passed.
