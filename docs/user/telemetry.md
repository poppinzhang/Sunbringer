# Diagnostic data

Sunbringer collects no product usage data: nothing reports which features, providers, or models you
use. Diagnostics leave your machine only when you point them at a receiver of your own.

## Export diagnostics to your own receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings > Maintenance > Diagnostics**, select an environment, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart that environment's server. The receiver must be reachable from the server's machine.
**Test** sends an empty export from the server to check an endpoint before or after you save it;
saved endpoints are checked when the section opens. Checks send authentication headers only to
the running endpoint configured for that signal. Checks do not follow redirects.

Endpoints saved in Settings use no authentication headers. For an authenticated receiver, configure
the endpoint and its matching headers on the server, then restart the server:

- Set `SUNBRINGER_OTLP_*_URL` and `SUNBRINGER_OTLP_HEADERS`. Use
  `SUNBRINGER_OTLP_PROTOCOL=http/protobuf` for a receiver that requires protobuf.
- Alternatively, use the standard `OTEL_EXPORTER_OTLP_ENDPOINT` or a per-signal
  `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` with the corresponding headers and protocol variables.

In Settings, **Set by environment** identifies the override. **Test** checks that running endpoint.
