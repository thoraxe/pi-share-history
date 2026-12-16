# Jira broker

The reference Jira broker is a dependency-free Node CLI. The Pi extension's
`jira` source and destination adapters start it as a local process for
`/share continue --from jira` and `/share push jira`. The broker talks to Jira
Cloud REST directly and holds the Atlassian credential, so the extension never
receives it.

It needs Node 22.18 or later and no dependency outside the Node standard
library.

## Install

One repository clone installs the extension and the broker together. If you
already installed the extension, the broker is present:

```sh
git clone https://github.com/thoraxe/pi-share-history.git
cd pi-share-history
node --check broker/jira-broker.mjs
```

Point the extension at the broker script with an absolute path:

```sh
export PI_SHARE_JIRA_SITE='https://jira.example.com'
export PI_SHARE_JIRA_BROKER='/absolute/path/to/pi-share-history/broker/jira-broker.mjs'
```

The adapter starts a broker path that ends in `.js` or `.mjs` through the Node
executable that runs the extension, so the `.mjs` script needs no executable
bit and no wrapper.

## Config file

The broker reads its configuration from one JSON file with the fields `site`,
`email`, and `token`. The default path is
`<user home directory>/.pi-share-history/jira-broker.json`. Set
`PI_SHARE_JIRA_BROKER_CONFIG` to override the path with an absolute path:

```sh
mkdir -p ~/.pi-share-history
cat > ~/.pi-share-history/jira-broker.json <<'EOF'
{
  "site": "https://jira.example.com",
  "email": "you@example.com",
  "token": "your-api-token"
}
EOF
```

`site` is an absolute HTTPS URL with no path, query string, fragment, or user
info. It must name the same Jira site as `PI_SHARE_JIRA_SITE`; the publisher
sets both. `email` and `token` are the Atlassian email address and API token
that Jira Cloud Basic authentication requires. A missing file, invalid JSON,
or an invalid value makes the broker print a failure result; it never prompts
for a credential.

**Restrict the config file to the user account that runs the broker.** It holds
the API token:

```sh
chmod 600 ~/.pi-share-history/jira-broker.json
```

The extension never reads the config file and never reads
`PI_SHARE_JIRA_BROKER_CONFIG`.

## API token setup

Create the API token in Atlassian account settings:

1. Open `https://id.atlassian.com/manage-profile/security/api-tokens`.
2. Select **Create API token**, name it, and copy the value.
3. Put the value in the `token` field of the config file.
4. Use the email address of that Atlassian account in the `email` field.

The token is a publisher secret. Do not commit it to Git and do not put it in
shared shell configuration. The broker sends it only to the `site` origin over
HTTPS.

## Use

The extension starts the broker for each read and each write. A manual run
looks the same:

```sh
# A read: an empty standard input names a read.
node broker/jira-broker.mjs PROJ-123 < /dev/null

# A write: the snapshot arrives as JSON on standard input.
node broker/jira-broker.mjs PROJ-123/sess-1.snapshot.v1.json < snapshot.json
```

The broker prints one JSON result to standard output and exits with status
zero, also for a failure result. A failure result holds `ok: false` and an
`error` field that names the failure.

A release that ships a broker change needs one recorded round-trip run against
a real Jira Cloud site. See [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md).
