# Homebridge SENZ WiFi

Unofficial Homebridge dynamic-platform plugin for Raychem T2 / SENZ WiFi floor-heating thermostats. Uses an **undocumented legacy Pentair cloud API**. This is not affiliated with or endorsed by Chemelex, Raychem, Pentair, or Homebridge.

> **Compatibility:** Homebridge 2.x on Node.js 22.12+, 24 or 26. The legacy API is undocumented; supervise first-time installation and verify thermostat responses before relying on automations.

## Features

- Native HomeKit thermostat: current temperature, active target and manual setpoint
- SENZ automatic schedule exposed as an **Auto** switch
- **Away** switch: sets a fixed manual temperature (configurable, defaults to **11 °C**); **not** the SENZ app's native Vacation/Holiday mode
- **Boost** switch: 24 °C for two hours
- Polling (at least every 30 seconds), time-zone-aware schedule display, and sanitized diagnostics
- Controlled API-session recovery on repeated polling failures

## Install

Search for `homebridge-senz-wifi` in the Homebridge UI Plugins page. Alternatively, use the npm installation environment used by Homebridge:

```sh
npm install --global homebridge-senz-wifi
```

On an existing installation, back up Homebridge first and retain the same child bridge and accessory cache.

## Configuration

Configure the platform in Homebridge UI (Settings for the plugin) or under `platforms` in `config.json`:

```json
{
  "platform": "SenzWifi",
  "name": "SENZ WiFi",
  "email": "YOUR_SENZ_ACCOUNT_EMAIL",
  "password": "YOUR_SENZ_ACCOUNT_PASSWORD",
  "awayTemperature": 12,
  "pollSeconds": 60,
  "timeZone": "Europe/Stockholm"
}
```

The thermostat `serialNumber` is optional when the API returns exactly one device. Keep the account email/password out of GitHub, issue reports, screenshots and logs. Child Bridge configuration, if already present in Homebridge, should be retained when reinstalling.

**Important:** The existing accessory UUID formula (`senz-wifi-` + serial number), plugin identifier (`homebridge-senz-wifi`) and platform alias (`SenzWifi`) have been preserved to minimize the risk of HomeKit considering the thermostat a new accessory. Back up Homebridge settings before uninstalling/reinstalling, and do not delete cached accessories or remove the existing Child Bridge unless necessary.

## Logging and troubleshooting

The plugin logs mode changes using `RegulationMode`, `ManualTemperature` and `VacationEnabled`, along with sanitized polling failure and session-renewal messages. It does not log passwords, HTTP response bodies, session IDs or thermostat serial numbers. It sends credentials, session IDs and thermostat state only to the configured legacy service origin over HTTPS. The legacy API requires the session ID in the query string; never share HTTP traces. Redirects are rejected. The Homebridge configuration and backups contain the account credentials; restrict access and do not publish them. There is no separate analytics or telemetry service. HomeKit may temporarily show a stale state when the remote API is unreachable.

## Development checks

```sh
npm run check
npm test
npm pack --dry-run
```

Tests use simulated API responses and a Homebridge API stub. They do not contact a real thermostat.

## License

MIT; see [LICENSE](LICENSE). Copyright is attributed to the project contributors.
