# Jira Broker

The Jira broker is a reference CLI. It lives in `broker/` and implements the broker contract in `snapshot-contract.md`. The `jira` source and destination adapters start it as a local process under rules 29 to 30. The broker talks to Jira Cloud and holds the Atlassian credential. ADR 0011 keeps the credential in the broker. ADR 0018 records the transport decision. This file defines the reference deliverable: its interface, transport, configuration, install, tests, and release verification.

## Behavioral Rules

### Interface

1. The `jira` broker MUST live in `broker/` in the repository. It MUST NOT ship inside the extension package. `snapshot-contract.md` rule 29 applies. [DONE: #82]
2. The broker MUST implement the read flow of `snapshot-contract.md` rules 18u and 18v. [DONE: #82]
3. The broker MUST implement the write flow of `snapshot-contract.md` rules 19m to 19p. [DONE: #82]
4. The broker MUST accept the locator as the one argument. For a write, it MUST read the snapshot as JSON from standard input. `snapshot-contract.md` rules 29f and 29g apply. [DONE: #82]
4a. The broker MUST select the flow from the standard input. An empty standard input names a read. Standard input that is not empty names a write. [DONE: #82]
5. For a read, the broker MUST accept a locator that holds the issue key alone, or the `snapshot-contract.md` rule 4h form. For a write, it MUST accept only the rule 4h form. For another locator form, it MUST print a failure result. [DONE: #82]
5a. The broker MUST print a failure result for a wrong argument count. It MUST print a failure result for standard input that is not a JSON object. [DONE: #82]
6. The broker MUST print one broker result to standard output. It MUST exit with status zero, also for a failure result. [DONE: #82]
7. The broker MUST NOT print a credential to standard output or to standard error. [DONE: #82]
8. The broker MUST run on Node 22.18 or later. It MUST use no dependency outside the Node standard library. [DONE: #82]

### Transport

9. The broker MUST talk to Jira Cloud REST directly over HTTPS. It MUST send the email address and the API token as Basic authentication credentials on every request to the site origin. It MUST print a failure result for a certificate that does not verify. [PLANNED: #86]
10. For a read, the broker MUST list the ticket attachments with `GET /rest/api/2/issue/<issue key>?fields=attachment`. [DONE: #82]
11. For a read, the broker MUST download the attachment body from the `content` URI of that attachment. It MUST reject a `content` URI whose origin differs from the site origin. It MUST reject a `content` URI that does not use HTTPS. [DONE: #82]
11a. The broker MUST print a failure result for an attachment body that is not a JSON object. [DONE: #82]
11b. For a read, the broker MUST follow at most one redirect from the content request. It MUST send no credential to the redirect target. [PLANNED: #86]
11c. The broker MUST accept a redirect target only when the target uses HTTPS and the target host equals the media host. [PLANNED: #86]
11d. The broker MUST print a failure result for any of these cases: [PLANNED: #86]
- The content response is a redirect with no `Location` header.
- The redirect target breaks a condition in rule 11c.
- The redirect target response is itself a redirect.
Each case MUST become a failure result that names `transport failure` in the `error` field.
12. The broker MUST reject an attachment whose `mimeType` metadata value is not the snapshot media type. It MUST compare the type and the subtype and MUST ignore media-type parameters. It MUST NOT check the media type of the download response. For the comparison, `snapshot-contract.md` rule 9a applies. [PLANNED: #86]
13. The broker MUST stop a download when the attachment body exceeds 21 MiB. It MUST print a failure result. It MUST NOT print a result that holds partial content. [DONE: #82]
14. For a write, the broker MUST upload the snapshot with `POST /rest/api/2/issue/<issue key>/attachments` as multipart form data. The file part MUST carry the attachment name and the snapshot media type. The form field name MUST be `file`. [DONE: #82]
15. For a write, the broker MUST send the `X-Atlassian-Token: no-check` header on the upload request. [DONE: #82]
16. For a write, the broker MUST delete every same-name attachment on that ticket before the upload. It MUST delete one attachment with `DELETE /rest/api/2/attachment/<attachment id>`. `snapshot-contract.md` rule 19n applies. [PLANNED: #86]
17. These cases apply to a response from the site origin. The broker MUST treat a `404` response as a missing ticket or a missing attachment. It MUST treat a `401` response as an authentication failure. It MUST treat a `403` response as a permission failure. It MUST treat another error status as a transport failure. Each case MUST become a failure result that names the case in the `error` field. [PLANNED: #86]
17a. The broker MUST treat a redirect target response with a status other than `200` as a transport failure. The failure result MUST name the case in the `error` field. [PLANNED: #86]

### Configuration

18. The broker MUST read its configuration from one JSON file. The file MUST hold the fields `site`, `email`, and `token`. [DONE: #82]
19. `site` MUST hold an absolute HTTPS URL with no path, query string, fragment, or user info. `email` and `token` MUST hold non-empty strings. [DONE: #82]
20. The broker MUST read the config file from `<user home directory>/.pi-share-history/jira-broker.json` by default. The user home directory is the home directory of the user that starts the broker. [DONE: #82]
21. When `PI_SHARE_JIRA_BROKER_CONFIG` is set, the broker MUST read the config file from that entry instead. The entry MUST hold an absolute path. An entry that is not an absolute path MUST print a failure result that names the entry. [DONE: #82]
22. When the config file is missing, is not JSON, or holds an invalid value, the broker MUST print a failure result that names the problem. A missing field counts as an invalid value. It MUST NOT prompt for a credential. `snapshot-contract.md` rule 29e applies. [DONE: #82]
23. The extension MUST NOT read the broker config file. It MUST NOT read `PI_SHARE_JIRA_BROKER_CONFIG`. `snapshot-contract.md` rule 29b applies. [DONE: #82]
23a. The broker MUST read the media host from `PI_SHARE_JIRA_MEDIA_HOST` when that entry is set. The entry MUST hold a host name. An entry that is empty or not a host name MUST print a failure result that names the entry. An entry that equals the host of `site` MUST also print a failure result that names the entry. When the entry is not set, the media host MUST be `api.media.atlassian.com`. The extension MUST NOT read `PI_SHARE_JIRA_MEDIA_HOST`. [PLANNED: #86]

### Install

24. The broker MUST ship in the same repository as the extension. One repository clone installs both. [DONE: #82]
25. The repository MUST hold install documentation for the broker. The documentation MUST cover the clone install, the config file, and the API token setup. [DONE: #82]
26. The documentation MUST tell the publisher to restrict the config file to the user account that runs the broker. The config file holds the API token. [DONE: #82]

### Tests

27. The broker test suite MUST run the broker against a local fake HTTPS endpoint. It MUST NOT reach a live Jira site. [DONE: #82]
28. The fake endpoint MUST serve the response shapes of the real Jira Cloud: [PLANNED: #86]
- The issue response for `fields=attachment`.
- The content response as one redirect with an HTTPS `Location` on the media host.
- The attachment bytes from a fake media endpoint on the redirect target. The media type of the download response differs from the metadata media type.
- The multipart upload request.
- The singular delete request.
The fake endpoint MUST reject an upload whose form field name is not `file`.
29. Tests MUST cover a full read and a full write. They MUST cover a repeated write to one ticket. They MUST assert that the ticket holds exactly one attachment with that name. [DONE: #82]
30. Tests MUST cover an authentication failure with status `401` and a permission failure with status `403`. [DONE: #82]
30a. Tests MUST assert that a failure result names its case in the `error` field. [DONE: #82]
31. Tests MUST cover the content redirect. The test suite sets `PI_SHARE_JIRA_MEDIA_HOST` so the redirect target is the fake media endpoint. The tests MUST assert these: [PLANNED: #86]
- The broker follows exactly one redirect.
- The broker sends no credential to the redirect target.
- The read returns the attachment bytes.
31a. Tests MUST cover a certificate that does not verify. [DONE: #82]
31b. Tests MUST cover a redirect flow that fails. The covered cases are: [PLANNED: #86]
- A redirect response with no `Location` header.
- A second redirect from the redirect target.
- A redirect target on another host.
- A redirect target that does not use HTTPS.
- A redirect target response with a status other than `200`.
- A redirect on the issue list response.
31c. Tests MUST cover a content response with status `200` and no redirect. The test MUST assert that the read succeeds. [PLANNED: #86]
32. Tests MUST cover a ticket with no candidate attachment and a ticket with several candidate attachments. [DONE: #82]
33. Tests MUST cover a missing ticket, a missing attachment, and an upload failure. They MUST also cover a wrong upload form field name and a snapshot size that the site rejects. [DONE: #82]
33a. Tests MUST cover another locator form for a read and for a write. They MUST also cover a write whose locator holds the issue key alone. [DONE: #82]
33b. Tests MUST cover a wrong argument count. They MUST cover a write whose standard input is not a JSON object. [DONE: #82]
34. Tests MUST cover an attachment whose `mimeType` metadata value is not the snapshot media type. [PLANNED: #86]
34a. Tests MUST cover a `content` URI whose origin differs from the site origin. They MUST also cover a `content` URI that does not use HTTPS. [DONE: #82]
34b. Tests MUST cover an attachment body that is not a JSON object. [DONE: #82]
35. Tests MUST cover an attachment that exceeds 21 MiB. They MUST assert that the broker returns no partial content. [DONE: #82]
36. Tests MUST cover a missing config file and a config file that is not JSON. They MUST also cover a config file with a missing field and an invalid `site` value. They MUST cover a `PI_SHARE_JIRA_BROKER_CONFIG` entry that is not an absolute path. They MUST also cover an empty `email` value and an empty `token` value. [DONE: #82]
36a. Tests MUST cover a `PI_SHARE_JIRA_MEDIA_HOST` entry that is empty, is not a host name, or equals the host of `site`. [PLANNED: #86]
37. Tests MUST assert that the broker sends the credential only to the site origin. They MUST assert that the result and standard error hold no credential. [DONE: #82]

### Release verification

38. The repository MUST hold a release checklist for the broker. The checklist MUST require one round-trip run against a real Jira Cloud site before a release that ships a broker change. [DONE: #82]
39. The round-trip run MUST push one snapshot to a test ticket with `/share push jira`. It MUST continue from that ticket with `/share continue --from jira`. [DONE: #82]
40. A person MUST perform the round-trip run or observe it. The checklist record MUST name the site, the issue key, the date, and the outcome. The record MUST live in the repository with the checklist. [DONE: #82]
41. The broker test suite MUST NOT depend on the round-trip run. [DONE: #82]

## Configuration Surface

- Config file: one JSON file with the fields `site`, `email`, and `token`.
- `site`: an absolute HTTPS URL with no path, query string, fragment, or user info.
- Default config path: `<user home directory>/.pi-share-history/jira-broker.json`.
- Config path override: `PI_SHARE_JIRA_BROKER_CONFIG`, an absolute path. The broker reads it. The extension does not.
- Jira Cloud REST endpoints:
  - List attachments: `GET /rest/api/2/issue/<issue key>?fields=attachment`.
  - Download: the `content` URI of the attachment. The content response MAY redirect once. The redirect target uses HTTPS on the media host. The broker sends no credential to the redirect target.
  - Upload: `POST /rest/api/2/issue/<issue key>/attachments`, multipart form data with the `X-Atlassian-Token: no-check` header.
  - Delete: `DELETE /rest/api/2/attachment/<attachment id>`.
- Authentication: Basic authentication with the email address and the API token on every request to the site origin.
- Media host: `api.media.atlassian.com` by default. `PI_SHARE_JIRA_MEDIA_HOST` overrides it. The broker reads it. The extension does not.
- Broker stop: `snapshot-contract.md` rule 29h sets the stop for the `jira` adapters to 60 seconds.
- Attachment read cap: 21 MiB, the `snapshot-contract.md` rule 8 snapshot limit.

## Constraints

- The broker config file holds the Atlassian API token. It is a publisher secret. The publisher restricts its file permissions to the owning user account.
- The extension never reads the broker config file and never receives the API token.
- The broker `site` value and `PI_SHARE_JIRA_SITE` name the same Jira site. The publisher sets both. A drift reads the wrong site and the adapter cannot detect it.
- Jira Data Center is out of scope for the reference broker. The broker contract stays deployment-agnostic. A Data Center broker is a separate implementation.
- The broker test suite stays hermetic. The round-trip run against a real Jira Cloud site is a release step, not a test.
- The broker touches only the named ticket and its attachments. It changes no other Jira data.

## Planned Changes

| Ticket | Summary |
|---|---|
| #82 | Add the reference Jira broker CLI: the direct Jira Cloud REST transport, the config file, the install documentation, the test rules, and the release checklist. |
| #86 | Match the real Jira Cloud download, delete, and media-type shapes: a pinned media redirect, the singular delete path, and the metadata media-type check. |
