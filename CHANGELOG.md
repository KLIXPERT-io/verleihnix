# Changelog

All notable changes to verleihnix. The format is [Keep a Changelog](https://keepachangelog.com);
versions are [semver](https://semver.org).

## [0.3.1] - 2026-12-23

The first public release. Older versions were internal and are not published.

### Added

- **An install script.** `curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | sh`
  gets the newest release, checks its sha256 and puts `vx` in `~/.local/bin`.
- **`acme/guide`**, a made-up example template with two presets, in `templates/`.

### Changed

- `vx update` needs no login.
- `vx lm migrate` without a workspace template writes `acme/guide@^1` as the template to replace.

### Removed

- The npm install instructions. There is no npm package called `verleihnix` from us.
