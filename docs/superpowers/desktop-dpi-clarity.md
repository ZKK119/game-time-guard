# Desktop DPI clarity fix

Baseline: 0af9b46. Scope: desktop/Guard.cs only.

The executable previously did not explicitly enable Windows DPI awareness. AutoScaleMode.Dpi alone does not declare process awareness. Windows bitmap scaling is a plausible contributor to the user's report of blurry text; visual improvement still requires user comparison on the actual installed window.

Change: call SetProcessDPIAware before any startup branch creates a window. This declares SystemAware and preserves the single-file .NET Framework build. No PerMonitorV2 configuration file is shipped; the transient experimental config was removed. Fonts and font sizes are unchanged.

Added --dpi-info diagnostic, which writes only to the executable directory when explicitly invoked. Actual candidate result on this desktop: DpiAware=True, DpiX=144, DpiY=144. This verifies awareness on the current 150% desktop, not dynamic cross-monitor DPI support.

Enabling awareness exposed five label/control overlaps in the existing arrival-action and prompt-text settings pages. Increased vertical spacing; overlap selftests now pass. Scroll containers remain enabled.

Verification: pytest 1 passed, 1 pre-existing AnyIO deprecation warning; isolated compiled candidate SelfTest 132 passed, 0 failed; git diff --check passed. No changes to the user's Windows scaling, ClearType, real settings, autostart or existing installation.

Candidate: C:/tmp/sg-candidate/SoftwareGuard.exe, 279040 bytes. SHA256 c5d6c458e39a83d09064e26a86a8ad5dd507ee8b7adb4e12a42003e7b4cd9d2e.

Limits: SystemAware can still be bitmap-scaled after moving to a display with different DPI or changing DPI while running. Restart on the intended display. Actual font sharpness has not been confirmed by user visual comparison; no claim of testing 100%/125% settings is made.
