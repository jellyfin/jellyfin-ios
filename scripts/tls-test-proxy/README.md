# mTLS test proxy

A local [Caddy](https://caddyserver.com) reverse proxy for testing the app's custom CA and client certificate (mTLS) support against a real Jellyfin server. Development only.

| Port | Protocol | What it does |
|---|---|---|
| 8920 | https | Server certificate from a private CA. A client certificate is **required**. `/tls-test/test.m4a` is a short test audio file (created by `generate.sh`); everything else goes to Jellyfin. |
| 8921 | https | Server certificate from the same private CA. No client certificate. |
| 8922 | https | Expired server certificate (valid until 1 February 2020). |
| 8923 | https | Server certificate for `wrong.example`, so it does not match the address. |
| 8924 | https | Server certificate valid for 10 years, which iOS refuses (at most 825 days). |
| 8930 | http | Serves `ca.pem`, `client.p12` and `client-expired.p12` (expired on 1 February 2020), for "Import from URL". |

The proxy forwards requests to `JELLYFIN_UPSTREAM` (default `localhost:8096`) and keeps the path, so a server with the base URL `/jellyfin` is reached at `https://localhost:8920/jellyfin`.

## Setup

Install Caddy once (MacPorts):

```sh
sudo port install caddy
```

Start the proxy. The first run creates the certificates in `certs/`:

```sh
scripts/tls-test-proxy/run.sh
# or with a server on another machine:
JELLYFIN_UPSTREAM=192.168.1.10:8096 scripts/tls-test-proxy/run.sh
```

To create new certificates, run `scripts/tls-test-proxy/generate.sh`. It uses the LAN address of `en0` in the server certificate, so a real device can also connect. Set `LAN_IP` to change it. The password of `client.p12` is `jellyfin` (set `P12_PASSWORD` to change it).

## Check with curl

```sh
cd scripts/tls-test-proxy
# Works:
curl --cacert certs/ca.pem --cert certs/client.pem --key certs/client.key https://localhost:8920/jellyfin/System/Info/Public
# Fails, no client certificate:
curl --cacert certs/ca.pem https://localhost:8920/jellyfin/System/Info/Public
# Works, custom CA only:
curl --cacert certs/ca.pem https://localhost:8921/jellyfin/System/Info/Public
```

## Test in the app (simulator)

1. Add the server `https://localhost:8920/jellyfin`.
2. The app says the certificate is not trusted. Choose **From URL** and enter `http://localhost:8930/ca.pem`.
3. The app says the server requires a client certificate. Choose **From URL**, enter `http://localhost:8930/client.p12`, then the password `jellyfin`. The app then offers to trust the client CA contained in the file. That's not needed, so choose **Don't Trust**.
4. The server is added. Log in and play something, in both the web player and the native player (Settings → Use Native Video Player).

To check the error messages, trust `ca.pem` for ports 8922, 8923 and 8924 (add each server, then import the CA when asked). The app then explains why each one fails: expired, wrong address, or refused by iOS.

To check an expired client certificate, import `http://localhost:8930/client-expired.p12` (password `jellyfin`) for 8920. The app warns about it, and the server then refuses it.

To remove all certificates, use **Clear Certificates** in Dev Settings. To open Dev Settings, long-press the app version at the bottom of Settings.

On a real device, use the Mac's LAN address instead of `localhost`.

## How the app uses the certificates

- **Web view, `fetch` and the Jellyfin SDK** answer the TLS challenges themselves (hooks in `ios/Jellyfin/Tls/JFTlsHooks.m`).
- **The native player (AVPlayer)** can't do that: AVFoundation never passes TLS challenges of https URLs to the app. For servers with certificates, the player loads media through a local proxy (`JFTlsLoopbackProxy`). It listens on `127.0.0.1` only, and its URLs contain a random secret.
