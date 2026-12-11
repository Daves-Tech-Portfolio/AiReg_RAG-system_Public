# Expanded corpus architecture

The Index reconciles immutable evidence by manifest. Each membership stores
edition, jurisdiction, issuer, and a stable locator. The membership references
a content-addressed payload. A matching text-and-model input can reuse its
embedding across manifests. Approval binds the exact candidate content to the
expected generation. Publication advances an audited pointer atomically and
a rollback can restore the approved predecessor.

Expanded search accepts a service-authorized POST with a jurisdiction and
explicit historical date. The request may add an authority, entity or source
filter. Hybrid retrieval uses a semantic query only for embedding and a
canonical query for lexical ranking. Its opt-in lexical fallback remains
subject to release and freshness rules. An inactive candidate cannot serve
or change the catalogue's active evidence counts.

Production capture registries, candidate membership and source payloads are
supplied separately in a protected environment. This review tree includes the
implementation, contracts and synthetic transaction and retrieval tests.

[Source change workflow](source-change-pr.md) · [Endpoint reference](index-operations.md)
