"use strict";

// Up to 0.9.0-rode.18 the launchers turned the updater off themselves and marked that with OMP_WEB_ALLOW_OMP_UPDATE.
// Installed services saved both, and children of such a server inherit them. Required first by every launcher, so only a
// value the user set disables updates or is written into a service.
if (process.env.OMP_WEB_ALLOW_OMP_UPDATE === "1") {
  delete process.env.OMP_WEB_DISABLE_AUTOUPDATE;
  delete process.env.OMP_WEB_ALLOW_OMP_UPDATE;
}
