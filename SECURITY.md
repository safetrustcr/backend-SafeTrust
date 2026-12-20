# Security Policy

SafeTrust handles P2P rental escrow, payment settlements, and user authentication. We take security reports seriously and ask researchers to report vulnerabilities **privately** rather than opening public GitHub issues.

---

## Supported Versions

Security fixes are actively maintained on the following branch:

| Branch / Release | Supported |
| --- | --- |
| `main` (current production & active development) | :white_check_mark: Yes |
| Feature branches & historical commits | :x: No |

---

## How to Report a Vulnerability

Please report suspected vulnerabilities privately using **GitHub Security Advisories** so maintainers can investigate and patch before public disclosure:

- **Private Advisory Form:** [Report a vulnerability on GitHub](https://github.com/safetrustcr/backend-SafeTrust/security/advisories/new)
- **Do not** open a public GitHub issue, pull request, or discussion describing an unpatched vulnerability.

### What to Include

To help us reproduce and resolve the issue quickly, please provide:

1. **Affected component** (e.g., `webhook/`, `metadata/`, `agent/`, `x402/`, or contract integration).
2. **Vulnerability class** (e.g., auth bypass, Hasura permission leak, signature replay, SQL injection, escrow state-machine flaw).
3. **Step-by-step reproduction** (requests, payloads, or minimal test case).
4. **Impact assessment** (what an attacker could read, modify, or forge).

---

## Response Timeline

| Milestone | Target SLA |
| --- | --- |
| Initial acknowledgement | Within **48 hours** |
| Triage & severity assessment | Within **5 business days** |
| Remediation plan / fix timeline | Shared once confirmed with the reporter |

We coordinate responsible disclosure with the reporter and credit researchers (if desired) once a fix is deployed.

---

## Scope

### In Scope

- **`webhook/` service:** Firebase authentication sync, HMAC signature verification, escrow state transitions, reconciliation endpoints, and PostgreSQL queries.
- **Hasura GraphQL (`metadata/` & `migrations/`):** Role-based permissions (`guest`, user, tenant isolation), row-level access rules, event triggers, and action handlers.
- **`agent/` & `x402/` payment flows:** MPP / x402 settlement verification, payment receipts, wallet linking, and scoped sessions.
- **Smart-contract integration:** Stellar / TrustlessWork escrow interactions, transaction verification, and key/address validation.

### Out of Scope

- Denial-of-Service (DoS / DDoS) or volumetric spam against public endpoints.
- Social engineering, phishing, or physical attacks against contributors or users.
- Findings in third-party dependencies already tracked publicly without a demonstrated exploitable path in SafeTrust.
- Automated scanner output without a reproducible impact proof.

---

## Maintainer Note (Enabling Private Reporting in GitHub)

If **Report a vulnerability** is not yet visible on the **Security** tab, a repository administrator must enable it once in GitHub:

> **Repository Settings → Code security → Private vulnerability reporting → Enable**
