# Changelog

## 0.5.2

- Reject HTTP redirects to prevent credential forwarding.
- Omit server-supplied error content from logs and remove serial-number fragments from logs.
- Add privacy regression tests and public package metadata.

## 0.5.1 - 2026-11-24

- Preserved the working HomeKit thermostat, Auto, Away and Boost behavior.
- Added controlled API-session recovery and diagnostic logging (from the user's deployed v0.5.1 source).
- Converted the Homebridge initializer to an ESM default export for Homebridge 2.
- Corrected npm package version and Node/Homebridge engine declarations.
- Added reproducible packaging checks and tests.
