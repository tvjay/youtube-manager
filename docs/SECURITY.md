# Security settings and incident steps

Settings live in `/etc/overlay-relay.env`. Run `systemctl restart overlay-relay` after any change.
A restart stops music that is playing.

## Who gets in

| Setting | Effect | Default |
|---|---|---|
| `ALLOWED_CHANNEL_ID` | The only YouTube channel that may connect. Needed for the first sign-in; the sign-in page shows the ID. | the channel already connected |
| `ADMIN_EMAILS` | Comma-separated accounts that may delete (broadcasts, stream keys, songs, graphics), disconnect, and see or end sign-ins | whoever first connected the channel |
| `SESSION_DAYS` | Longest a sign-in lasts | 7 |
| `SESSION_DAYS_OTHERS` | The same for anyone who isn't the owner; never more than `SESSION_DAYS` | 7 |
| `SESSION_IDLE_HOURS` | A sign-in unused this long ends | 72 |
| `MAX_LIBRARY_MB` | Music library size limit | 4096 |
| `CHAT_STREAM` | `off` makes the control room poll chat instead of streaming it | on |
| `CHAT_STREAM_PAUSE_SECONDS` | Rest between chat stream connections: less quota, later messages | 0 |

Brand Account sign-ins can report the same address for every manager. In that case the owner
rule can't tell managers apart.

## What is open without a sign-in

Overlay pages have no key. Anyone who can reach the server can watch what's on screen, see what is
playing and download songs in the library. They can't change anything. An open Now Playing page can be given the
sound, so choose your keyer under **Music → Play the sound on**; then no other page gets it while the keyer is connected. If the server is reachable from
the internet, limit `/overlay/` to your own networks in nginx or the firewall.

## TLS certificate

Certificate and key are in `/etc/youtube-control-room/tls/`. How to check and replace them: [TLS.md](TLS.md).

## Audit trail

    journalctl -u overlay-relay | grep -E "audit:|sign-in"

## If something leaks

| What | Do this |
|---|---|
| Control key | Put a new random value in the env file (`openssl rand -hex 16`), restart, update any scripts that use it |
| A manager leaves | Remove them from the channel in Google, then end their sign-in under **Settings → Who is signed in** |
| YouTube token or server disk | Revoke the app at <https://myaccount.google.com/permissions> as the channel account, rotate the client secret, replace `/etc/overlay-relay.key`, restart, sign in again |
| Google client secret | Create a new secret in Google Cloud, update the env file, restart, delete the old secret |

## Backups

Back up `/etc/overlay-relay.env`, `/etc/overlay-relay.key` and `/var/lib/private/overlay-relay`, and keep
the backup private. Without the key file the stored token can't be read; sign in again to reconnect.

## Server baseline

- Automatic security updates (`unattended-upgrades`)
- Inbound firewall: 80 and 443 open, SSH from private networks only
- SSH keys only
- Check for known vulnerabilities: `debsecan --suite trixie --only-fixed`
- Tests: `node --test test/`
