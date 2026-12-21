# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 2.x.x   | :white_check_mark: |
| 1.x.x   | :x:                |
| < 1.0   | :x:                |

Security fixes are released for 2.x only. 1.x no longer receives fixes: upgrade with the
[migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2).

## Reporting a Vulnerability

We take security seriously. If you discover a security vulnerability, please report it responsibly.

**DO NOT** open a public GitHub issue for security vulnerabilities.

### How to Report

1. **Email**: Send details to [shayanhussain48@gmail.com](mailto:shayanhussain48@gmail.com)
2. **Subject**: Include "SECURITY" in the subject line
3. **Include**:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fix (if any)

### What to Expect

- **Acknowledgment**: Within 48 hours
- **Initial Assessment**: Within 1 week
- **Resolution Timeline**: Depends on severity
  - Critical: 24-48 hours
  - High: 1 week
  - Medium: 2 weeks
  - Low: Next release

### After Reporting

- We'll work with you to understand and validate the issue
- We'll develop and test a fix
- We'll release the fix and publicly disclose the vulnerability
- We'll credit you in the release notes (unless you prefer to remain anonymous)

## Security Best Practices

When using hitlimit:

1. **Use a shared store in production** (Redis, Valkey, Postgres, ...) when you run more than one instance; the memory store counts per process
2. **Set appropriate limits** - too high defeats the purpose, too low affects users
3. **Monitor rate limit hits** - unusual patterns may indicate attacks
4. **Use HTTPS** - IP-based limiting relies on accurate client IPs
5. **Set `trustProxy`** when behind a load balancer or CDN, so the client address is read from the proxy headers you trust and cannot be forged
6. **Keep IPv6 grouping on** - by default an IPv6 client is counted per /56 network, so it cannot dodge a limit by rotating addresses

Thank you for helping keep hitlimit secure!
