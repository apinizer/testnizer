---
title: Certificates
description: Add client certificates for mTLS and custom CA certificates for self-signed servers.
order: 5
section: Guides
---

Testnizer manages certificates per-project. Each project has its own
certificate store — certificates you add to one project are not visible to
others.

## Certificate store

Right-click the project in the tree, choose **Project settings** and open
**Certificates**. The store has two sections:

- **Client certificates** — presented to the server during TLS handshake
  (mutual TLS / mTLS)
- **CA certificates** — added to the trust anchor for verifying server
  certificates

## Client certificates (mTLS)

Client certificates let a server verify your identity at the TLS layer,
before any HTTP authentication. This is common in:

- Banking and financial services APIs
- Internal enterprise services
- API gateways configured with `require_client_cert`
- Government / public-sector endpoints

### Supported formats

| Format | Extension | Notes |
|---|---|---|
| PEM certificate + PEM private key | `.pem` / `.crt` + `.key` | Most common on Linux/macOS |
| PFX / PKCS#12 bundle | `.pfx` / `.p12` | Common on Windows; may require a passphrase |
| A saved keystore entry | — | An alias from a store in your [keystore library](/docs/keystore-studio) |

### Using a keystore instead of files

If the certificate already lives in a JKS or PKCS#12 you opened in
[Keystore Studio](/docs/keystore-studio), you can point at the alias rather than
exporting files first. Pick the store, pick the alias, done.

The private key stays in the app's main process — it is used to build the TLS
context and never reaches the renderer, so it cannot appear in the window,
in a log, or in an exported project.

This is additive: the file pickers above are unchanged and remain the default.
A keystore is one more source, not a replacement.

### Adding a client certificate

1. Under **Client Certificates**, click **Add Client Certificate** and pick the
   certificate file (`.crt`, `.cer` or `.pem`)
2. In the new row, type the server's host. Until you do, the certificate matches
   **every** host
3. Pick the private key in **KEY file**. For a `.pfx` / `.p12` bundle, pick it in
   **PFX file** instead; it is then used in place of the CRT and KEY files
4. If the key or the bundle has a passphrase, type it in **Passphrase**

There is no Save button: each change is saved as you make it. The checkbox at the
start of the row turns the certificate on or off.

### Hostname matching

Testnizer compares the certificate's host with the host in the request URL. A
scheme, port or path pasted into the field is ignored.

| Host | Matches |
|---|---|
| `api.example.com` | That host only |
| `*.example.com` | `example.com` and all its subdomains |
| `*` or empty | Every host |

If several enabled client certificates match a host, the one added **last** is used,
even when an earlier one names the host exactly. Avoid overlapping hosts, or turn
off the certificates you do not need.

### Runs present client certificates too

The **Collection Runner**, **test suites** and **scheduled runs** use the exact
same certificate logic as Send — a request that authenticates via mTLS when
you press Send authenticates the same way in a run.

Certificates are still matched to the request host, but a client certificate
whose host is `*` matches **every** host a collection touches — including
third-party APIs. Give every client certificate a specific host; a wildcard is
fine for CA / trust entries, but for a client certificate it means your
identity is presented to every host in the run.

Failures are loud: a matching certificate that cannot be loaded fails that
single request with a clear message instead of quietly going out
unauthenticated. `pm.sendRequest(...)` attaches no project certificate, on
either path.

## CA certificates (custom trust anchors)

Use this when your server presents a certificate signed by a private CA —
common in corporate networks and air-gapped environments where you manage your
own PKI.

Requests do not use the operating system's trust store. Add your private CA here even
if it is already installed on your computer.

### Adding a CA certificate

Under **CA Certificates**, click **Add CA Certificate** and pick the CA's `.crt`, `.cer`
or `.pem` file. The checkbox at the start of its row turns it on or off.

The CA applies to all HTTPS, WebSocket (wss://), and gRPC TLS connections
made from that project.

## Security notes

Testnizer copies the certificate and key files you pick into the `certs` folder of its
application data directory and reads them from there. The copies are **not** encrypted
by Testnizer: on macOS and Linux only your user account can read them, but anyone who
can read that folder can read the keys. Protect a key with a passphrase, and use disk
encryption, when that matters.

The passphrase is encrypted with the operating system's keychain (Electron
`safeStorage`). Where no keychain is available on Linux, it is stored without
encryption.

## Certificates in Git and project files

Certificate entries are part of the project, so they travel with Git and project files,
but secrets do not: a certificate **passphrase** or keystore key password is written as an
empty value and a pull or import never overwrites the one you have locally. A certificate
whose files (`.crt`, `.key`, `.pfx`), keystore entry or passphrase are not on this
computer arrives **disabled**, so a certificate that cannot load does not fail every
request to its host. Enable it after you add the files. A pull keeps the enabled or
disabled state you already have for a certificate.

On macOS the file pickers open folders whose names end in `.jks`, `.p12`, `.pfx` or
`.keystore` so you can browse into them.

## gRPC certificates

gRPC TLS uses the same project certificate store. In the gRPC editor's
**Connection** panel, pick **Mutual TLS** and select the hostname pattern that
matches your server. See the [gRPC guide](/docs/protocols/grpc) for details.
