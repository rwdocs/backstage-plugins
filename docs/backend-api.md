# RW backend API

## Read Markdown from navigation

Under the RW backend plugin URL, request `/site/:namespace/:kind/:name/navigation`
with an optional `sectionRef` query parameter. A readable item or active `scope`
includes a `page` object, for example:

```json
{ "sectionRef": "system:commerce/payments-api", "subpath": "runbook" }
```

Pass those fields as URL-encoded query parameters to
`/site/:namespace/:kind/:name/markdown` on the same site. The response is
`{ "markdown": "…" }`. A section root has `subpath: ""`. Entries without a
resolvable Markdown target, such as virtual folders, omit `page` but stay in the
navigation tree. A section entry can have both `section` for browsing and `page`
for reading its landing page.
