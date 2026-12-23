# AGENTS.md — Web Packages

These rules supplement the package conventions in [packages/AGENTS.md](../AGENTS.md).

- **Reject redirects on credential-bearing provider requests.** Configure the HTTP client to fail before following any redirect response. Regression coverage must prove that the redirect target is not contacted and that every credentialed provider opts into the policy. The configured endpoint necessarily receives the initial request; this prevents automatic forwarding of credentials or request data to another origin, not compromise of the configured endpoint.
- **Wrap a credential-bearing provider's response in `abortableResponse` before reading its body.** On Node 22, a request that rejects redirects loses its abort signal at a garbage collection after the response headers. Regression coverage must abort a stalled body whose `fetch` never delivers the abort.
